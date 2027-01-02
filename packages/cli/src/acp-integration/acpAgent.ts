/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { isSubscriptionSessionExpired } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { MCPOAuthProvider } from '@qwen-code/qwen-code-core/mcp/oauth-provider.js';
import { recordMcpEventAttendance } from '@qwen-code/qwen-code-core/mcp/events/attendance.js';
import { credentialsBindToConfiguredUrl } from '@qwen-code/qwen-code-core/mcp/silent-oauth-client-provider.js';
import { filterModelEntriesForDisplay } from '../utils/model-display-order.js';
import * as baseUrlLayers from './base-url-layers.js';
import { handleChapterTitle } from './chapter-title.js';
import {
  proposeMemoryImport,
  type MemoryImportModelInput,
} from '@qwen-code/qwen-code-core/memory/import-model.js';
import {
  buildAutomaticMemoryMeta,
  parseAcpAutomaticMemoryRequest,
  type SessionAutomaticMemoryPolicy,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';

import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import {
  findSessionAgentBinding,
  type SessionAgentNativeBinding,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  type ContentGeneratorConfig,
  type AuthRefreshMode,
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  AuthType,
  type ModelWireApi,
  resolveModelProtocol,
  tryResolveModelProtocol,
  resolveModelSelectionAuthType,
  hasVertexProjectConfigured,
  BTW_MAX_INPUT_LENGTH,
  ALL_PROVIDERS,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  clearCachedCredentialFile,
  createDebugLogger,
  findProviderById,
  getAllMemoryFilenames,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  getDefaultBaseUrlForProtocol,
  getDefaultModelIds,
  getScopedEnvContents,
  hasSessionWriterFence,
  QwenOAuth2Event,
  qwenOAuth2Events,
  resolveBaseUrl,
  MCP_BUDGET_WARN_FRACTION,
  MCPServerConfig,
  SessionService,
  SESSION_WRITER_RPC_CODES,
  SessionWriterUnavailableError,
  SESSION_TITLE_MAX_LENGTH,
  Storage,
  readAgentTrace,
  tokenLimit,
  getMCPDiscoveryState,
  getMCPServerStatus,
  initializeTelemetry,
  preloadContentGenerator,
  MCPDiscoveryState,
  MCPServerStatus,
  McpTransportPool,
  POOLED_TRANSPORTS_DEFAULT,
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  parseInvocationContext,
  findExistingProviderModels,
  resolveOwnsModel,
  ExtensionManager,
  ExtensionSettingScope,
  HookEventName,
  updateSetting,
  SessionEndReason,
  WorkspaceMcpBudget,
  DiscoveredMCPTool,
  restoreWorktreeContext,
  uiTelemetryService,
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
  InvalidMcpConfigError,
  isGatedMcpScope,
  MCPOAuthTokenStorage,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptReader,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  encodeSessionTranscriptCursor,
  isTurnResultRecordPayload,
  subagentGenerator,
  computeUniqueBranchTitle,
  normalizeDerivedBranchTitle,
  BranchPointInvalidError,
  SessionForkSourceUnavailableError,
  parseGoalSnapshotV2,
  parseGoalStateCause,
  ToolNames,
  ToolErrorType,
  FORK_SUBAGENT_TYPE,
  runManagedAutoMemoryDream,
  runManagedRememberByAgent,
  matchesAnyServerPattern,
  mcpServerRequiresOAuth,
  IMAGE_CAPABILITY,
  registerAcpEventLoopLagGauge,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  normalizeEventPayload,
  normalizeSnapshotPayload,
  startEventLoopLagMonitor,
  refreshMemoryInstruction,
  REASONING_EFFORT_TIERS,
  addDaemonRequestAttribute,
  extractDaemonTraceContext,
  withDaemonSpan,
  emptyGoalSnapshot,
  GoalConflictError,
  GoalInvalidTransitionError,
  GoalPersistenceUnavailableError,
  parseGoalControlRequest,
  type GoalControlRequest,
  type GoalRuntime,
  type GoalSnapshotV2,
  type GoalStateResponse,
  type AgentParams,
  ApprovalMode,
  type Config,
  type ConfigParameters,
  type ConfigInitializeOptions,
  type DeviceAuthorizationData,
  type DiscoveredMCPPrompt,
  type DiscoveredMCPResource,
  type McpBudgetEvent,
  type McpBudgetMode,
  type McpClientManager,
  type McpTransportKind,
  type ProviderConfig,
  type ProviderModelConfig,
  type ProviderSetupInputs,
  type ResumedSessionData,
  type SelectiveSessionRestoreOptions,
  type SendSdkMcpMessage,
  type SessionLiveRestoreProjection,
  type SessionRestoreProjection,
  type SessionArtifactEventRecordPayload,
  type SessionArtifactSnapshotRecordPayload,
  type WorkspaceRememberContextMode,
  type ChatRecord,
  type ToolInvocationGuard,
  type WorkflowParams,
  type WorkflowSourceRef,
  type WorkflowToolResult,
  type WorkflowRunRegistry,
  getWorkflowTaskMutationKey,
  isTerminalWorkflowStatus,
  tryWithWorkflowTaskMutation,
  listSavedWorkflows,
  resolveSavedWorkflowScript,
  claimInterruptedWorkflowRuns,
  claimInterruptedWorkflowRun,
  isWorkflowRunId,
  readWorkflowCheckpoint,
  readWorkflowSnapshot,
  snapshotArgsUnavailable,
  WorkflowCheckpointUnwritableError,
  WorkflowJournalUnavailableError,
  type WorkflowStatus,
  type TurnResultRecordPayload,
  qualifySkillName,
  sessionIdContext,
  resolveAgentPersona,
  buildRemoteSessionAgentSystemPrompt,
  resolveModelId,
  buildModelIdContext,
  registerSession,
  getLastPeerInboxFailure,
  type InboundPolicy,
  SessionSourceService,
  SessionSourceError,
  hasTurnResourceWork,
  runWithTurnExtensionLease,
  UnsupportedTurnExtensionComponentError,
} from '@qwen-code/qwen-code-core';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  SESSION_PROMPT_RECONCILIATION_META_KEY,
  isSessionPromptReconciliationTarget,
} from '@qwen-code/qwen-code-core/services/session-prompt-reconciliation.js';
import {
  GeneratedUiStateError,
  GeneratedUiStateService,
} from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  AgentSideConnection,
  RequestError,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { isNotCurrentlyGeneratingCancelError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { Content } from '@google/genai';
import type {
  Agent,
  AuthenticateRequest,
  CancelNotification,
  ClientCapabilities,
  DeleteSessionRequest,
  DeleteSessionResponse,
  CloseSessionRequest,
  CloseSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  McpServer,
  McpServerHttp,
  McpServerSse,
  McpServerStdio,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
  SessionModeState,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import { pickAuthMethodsForAuthRequired } from './authMethods.js';
import { AcpFileSystemService } from './service/filesystem.js';
import {
  DAEMON_ACP_NDJSON_LIMITS,
  ndJsonStream,
} from '@qwen-code/acp-bridge/ndJsonStream';
import { createAcpOutput, emitAcpConfigWarnings } from './acp-output.js';
import {
  createAcpSessionStartProfiler,
  type AcpSessionRestoreProfiler,
} from './acp-session-start-profiler.js';
import {
  assertSessionHasNoActiveHarnessTranscript,
  createSessionRestoreDiagnosticProfiler,
  loadSessionSettingsForRestore,
  resolvePersistedSessionIdForRestore,
  resolvePersistedSessionIdForRestoreCached,
} from './session-load-helpers.js';
import {
  ACP_CHILD_INDEX_CACHE_MAX_BYTES,
  ACP_CHILD_INDEX_CACHE_OVERSIZED_MAX_BYTES,
  HYDRATING_ACP_EXT_METHODS,
  IdleSessionHibernationManager,
} from './session/idle-session-hibernation.js';
import { configureSessionTranscriptIndexCacheLimits } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  CLIENT_GENERATION_CANCEL_REASON,
  runCancellableGeneration,
} from './generation-cancel.js';
import {
  applyRequiresCheckout,
  type QwenHookConfig,
  type QwenHookDefinition,
} from './hook-settings.js';
import {
  ACP_EVENT_LOOP_STALL_RESTART_MS,
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';
import { observeAcpToolResultWire } from '../nonInteractive/tool-result-boundary-diagnostics.js';
import { Readable } from 'node:stream';
import { normalizeDisabledToolList } from '../config/normalizeDisabledTools.js';
import { isGeneratedUiSettingEnabled } from '../config/generated-ui-settings.js';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  SessionExecutionEngineError,
  type SessionExecutionEngine,
} from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { buildShellTaskRuntimeStatus } from './session/shell-task-runtime.js';
import type { InterruptedShellNotice } from './session/interrupted-shells.js';
import { flushRecoveredShellReports } from './session/recovered-shell-reports.js';
import { shutdownInterruptionReason } from './session/session-shell-interruptions.js';
import {
  LOAD_RESPONSE_FRAME_MARGIN_BYTES,
  UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES,
  appendRecoveredShellsToReplay,
  appendReplayUpdatesWithinLimits,
  restoreBackgroundAgentsOnResume,
} from './acp-agent-load-replay.js';
export { UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES };
import { expandHomeDir } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  canonicalizeAllowedRoot,
  resolveAddedDirectoryTarget,
  statTrustedSessionCdTarget,
} from './acp-agent-lazy-cd.js';
import { getBtwSession } from '@qwen-code/qwen-code-core/agents/btw-session.js';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import {
  UserFeedbackEvent,
  UserFeedbackRating,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import { formatBtwToolCallNotice } from '../ui/utils/btw-view.js';
import { deleteSession } from './session-delete.js';
import { handleSessionRecap } from './session-recap-ext.js';
import { forkSession } from './acp-agent-fork-session.js';
import {
  abortControllerMaps,
  cancelSessionTitleSuggestion,
  handleSessionTitleSuggest,
} from './session-title-suggestion.js';
import { persistSessionUsageOnClose } from '../utils/usage-persistence.js';
import type { Stats } from 'node:fs';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoadedSettings } from '../config/settings.js';
import { getSubscriptionStartupFallbackModel } from '../config/modelProvidersScope.js';
import {
  getOperatorTrustSettings,
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
} from '../config/settings.js';
import { loadSettingsCached } from '../config/settings-cache.js';
import {
  canonicalWorkspacePath,
  isContainedRelative,
  isSameWorkspaceRoot,
  loadFreshSettingsForWorkspace,
  loadRequestSettings,
  loadSessionSettings,
  reloadWorkspaceEnvironment,
  safeWorkspaceCwd,
  sessionWorkspaceRoot,
  workspaceCwd as liveWorkspaceCwd,
} from './workspace-settings.js';
import {
  AcpWorkspaceSessionCache,
  readGeneratedUiStartupSettingWithCache,
  reconcileSessionHooksBeforePublish,
  reconcileSessionSettingsBeforePublish,
  type SessionSettingsSnapshotState,
} from './workspace/workspace-session-cache.js';
import { applyProjectHooksDecision, reloadHooks } from './hooks-reload.js';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../config/session-id.js';
import { loadMcpApprovals } from '../config/mcpApprovals.js';
import { normalizeProjectRoot } from '../config/approval-project-root.js';
import {
  getProjectHooksForApproval,
  getProjectHooksForApprovalFromRawWorkspace,
  getProjectHooksApprovalState,
  getSeparatedHookSettings,
  hashProjectHooks,
  summarizeProjectHooks,
} from '../config/hook-approvals.js';
import { assembleMcpServers } from '../config/mcpServers.js';
import {
  aggregatePoolRowStatus,
  classifyMcpServerOrigin,
  projectDisplayServerConfig,
  projectPoolOnlyMcpServers,
  resolveMcpTransportState,
  type PoolSnapshotByNameRow,
} from './mcp-status-projection.js';
import { recomputeMcpGating } from '../config/hot-reload.js';
import { applyHooksReloadToConfigs } from './hooks-settings-reload.js';
import {
  applyStandbyDeferredInitOptions,
  createAcpHooksSettingsWatcherLifecycle,
  deferBehindFirstTurnGate,
  ensureStandbyBootstrapSkillManager,
  type AcpHooksSettingsWatcherLifecycle,
  type AcpStandbyBootstrapOptions,
} from './standby/bootstrap-watchers.js';
import {
  prepareStandbyCache,
  reloadCompiledIndex,
} from './standby/compiled-index-control.js';
import {
  buildSessionHooksStatus,
  buildWorkspaceHooksStatus,
  serializeHookConfig,
} from './session-hooks-status.js';
import { buildWorkspaceExtensionsStatus } from './extensions-status.js';
import {
  REDACTED_MCP_SECRET,
  redactMcpServerSecrets,
  restoreRedactedMcpSecrets,
} from '../config/mcp-server-secrets.js';
import {
  buildPermissionSettings,
  normalizePermissionRules,
  PermissionRulesValidationError,
  PERMISSION_RULE_TYPES,
  readPermissionRuleSet,
  type PermissionRuleSet,
} from '../config/permission-settings.js';
import { createLoadedSettingsAdapter } from '../config/loadedSettingsAdapter.js';
import { isCompatibleLiveSessionSource } from '../runtime/live-session-source.js';
import { isUnprovenSweepReport } from '../runtime/managed-quarantine-report.js';
import {
  getConversationDirectoryName,
  hasVerifiableInode,
  isSameConversationPath,
  isSameDirectoryIdentity,
} from '../utils/conversation-directory-identity.js';
import { OverlayDirectoryPin } from '@qwen-code/serve/support/utils/overlay-directory-pin.js';
import type { ApprovalModeValue } from './session/types.js';
import { z } from 'zod';
import type { CliArgs } from '../config/config.js';
import {
  buildDisabledSkillNamesProvider,
  buildEnabledSkillNamesProvider,
  loadCliConfig,
  parseApprovalModeValue,
  SessionIdConflictError,
} from '../config/config.js';
import { resolveSkillSettings } from '../config/skill-settings.js';
import {
  createWorkspaceMemoryExtractionErrorLogger,
  shouldSuppressRememberErrorDetails,
  workspaceMemoryFailureCode,
  workspaceMemoryFailureDiagnostics,
} from '../runtime/workspace-remember-errors.js';
import { formatWorkspaceMemoryForgetSummary } from '../runtime/workspace-memory-summaries.js';
import { mapSkillConfigToStatus } from '../runtime/workspace-skills-mapping.js';
import {
  inactiveExtensionSkillRefs,
  isInactiveExtensionSkill,
} from './extension-skills.js';
import {
  applyWorkspaceRuntimeChange as applyRuntimeChange,
  refreshWorkspaceRuntimeContext,
} from './workspace-runtime-change.js';
import { Session, registerCreateSubSessionTool } from './session/Session.js';
import { registerDesktopProjectTool } from './session/desktop-project-tool.js';
import { acpModRowSites } from './session/acp-mod-session.js';
import * as toolCeiling from './session/tool-ceiling.js';
import {
  getSessionModelRouteIdentity,
  restoredSessionModelMatches,
  restoreSessionModelThenAuthenticate,
} from './session-model-persistence.js';
import {
  copyModelPreferences,
  getModelPreferenceKey,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { modelChannelKeyForCatalogModel } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import { applyRestoredSessionApprovalMode } from './session-approval-mode-persistence.js';
import { HistoryReplayer } from './session/history-replayer.js';
import { renderPreparedGoalUpdate } from './session/recovered-goal-update.js';
import { TurnSkillLeases } from './session/turn-skill-leases.js';
import { ActiveWorkReporter } from './active-work-reporter.js';
import { answerChannelPing } from './channel-ping.js';
import {
  childResult,
  notifyDaemon,
  requestDaemon,
  requestIdOf,
  serverNameOf,
  sessionIdOf,
} from './child-protocol.js';
import {
  shouldProbeChildHeap,
  startChildHeapProbe,
  type ChildHeapProbe,
} from './child-heap-probe.js';
import {
  bindShellSession,
  sampleShellRoots,
} from '@qwen-code/qwen-code-core/services/shell-root-samples.js';
import {
  captureReasoningSnapshot,
  hasGenericEffortMapping,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import {
  isQwenReasoningModel,
  isTieredEffortWireModel,
} from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import { isDashScopeProvider } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/provider/dashscope-detection.js';
import { getDeepSeekReasoningState } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { getRequestModel } from '@qwen-code/qwen-code-core/core/request-model.js';
import {
  applyReasoningSelection,
  buildModelReasoningConfigOption,
  buildModelReasoningRoutePreview,
  clearReasoningRequestOverrides,
  getConfiguredModelReasoning,
  getDeclaredEffortState,
  restoreFixedReasoningSelection,
  getThinkingStrengthForConfig,
  getReasoningEffortForDisplay,
  getDefaultReasoningConfig,
  getGptReasoningOverrideState,
  getModelConfiguration,
  hasTieredManifestReasoning,
  isReasoningOffBySavedPreference,
  isSystemReasoningPolicyDisabled,
  isSystemReasoningPolicyEnabled,
  isReasoningSelectionSupported,
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  parseReasoningSelection,
  validateReasoningSelection,
  SEED_REASONING_DEFAULT_META_KEY,
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NAMES,
  REASONING_EFFORT_NONE,
  applyHotReloadModelSwitch,
  resolveHotReloadModelSwitch,
  type ModelReasoningConfiguration,
} from './model-configuration.js';
import {
  buildReasoningEffortTransition,
  commitSessionReasoningPersistence,
  withReasoningEffortChangeMeta,
} from './session/reasoning-preference-persistence.js';
import {
  extractTrustedTurnModelOverride,
  runWithOptionalTurnModelOverride,
} from './session/turn-model-override.js';
import {
  deleteManagedSkill,
  installManagedSkill,
  setManagedSkillEnabled,
} from './skill-management.js';
import { handleSessionTeamStatusExtMethod } from './session-team-status.js';
import { buildSessionAgentsStatus } from './session/tasksSnapshot.js';
import {
  collectHistoryReplayUpdates,
  copyCumulativeUsage,
  createReplayCumulativeUsage,
  degradeReplayEnvelopeAppHtml,
  HistoryReplayLimitError,
  replayTranscriptRecordPage,
  validateLoadReplayEnvelope,
} from './session/history-replay-page.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  getCurrentAcpModelId,
  getModelConfigurationPurpose,
  parseAcpBaseModelId,
  sanitizeProviderBaseUrl,
} from '../utils/acpModelUtils.js';
import {
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from '../utils/aux-model-selector.js';
import {
  updateOutputLanguageFile,
  resolveOutputLanguageOrPreserveAuto,
  getOutputLanguageFilePath,
  writeOutputLanguageAndRegisterPath,
} from '../i18n/languageUtils.js';
import { runWithAcpRuntimeOutputDir } from './runtimeOutputDirContext.js';
import {
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
  parseSessionExternalRecordParams,
} from './session-external-record-params.js';
import {
  handleSessionLiveTranscript,
  handleSessionModelUsage,
} from './session-model-usage.js';
import { ACP_ERROR_CODES } from './errorCodes.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import { QWEN_CODE_SERVE_ENV } from '../config/acp-channel-fallback.js';
import { isSshWorkspaceExtMethodAllowed } from './ssh-workspace-guards.js';
import * as sandboxGuards from './sandbox-guards.js';
import {
  PeerMessaging,
  type PeerQueuedDelivery,
} from '../peerMessaging/peer-messaging.js';
import { isCrossSessionMessagingActive } from '../peerMessaging/enabled.js';
import { startNonInteractiveOpenAILogHousekeeping } from '../services/housekeeping/scheduler.js';
import { appEvents, AppEvent } from '../utils/events.js';
import {
  setLanguageAsync,
  getCurrentLanguage,
  SUPPORTED_LANGUAGES,
} from '../i18n/index.js';
import {
  createLocalWorkflowAncestorTrustProvider,
  loadTrustedFolders,
} from '../config/trustedFolders.js';
import { createParentWorkflowAncestorTrustProvider } from './workflow-ancestor-trust.js';
import { buildSavedWorkflowDetail } from './acp-agent-workflow-preview.js';
import {
  ACP_PREFLIGHT_KINDS,
  STATUS_SCHEMA_VERSION,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  PREPARE_SHUTDOWN_EXT_METHOD,
  SKIP_RETRY_DELAY_EXT_METHOD,
  mapDomainErrorToErrorKind,
  type AcpPreflightKind,
  type ServeErrorKind,
  type ServeMcpBudgetMode,
  type ServeMcpBudgetStatusCell,
  type ServeMcpDiscoveryState,
  type ServeMcpServerRuntimeStatus,
  type ServeMcpTransport,
  type ServeWorkspaceMcpToolStatus,
  type ServeWorkspaceMcpToolsStatus,
  type ServeWorkspaceMcpResourceStatus,
  type ServeWorkspaceMcpResourcesStatus,
  type ServePreflightCell,
  type ServePreflightKind,
  type ServeSessionLspStatus,
  type ServeSessionAgentsStatus,
  type ServeSessionAgentTrace,
  type ServeSessionResourcesStatus,
  type ServeSessionSavedWorkflowDetail,
  type ServeSessionSavedWorkflowStatus,
  type ServeSessionTaskRuntimeStatus,
  type ServeSessionTasksStatus,
  type ServeStatus,
  type ServeStatusCell,
  type ServeWorkspaceMcpServerStatus,
  type ServeWorkspaceMcpStatus,
  type ServeWorkspaceProviderModel,
  type ServeWorkspaceProviderStatus,
  type ServeWorkspaceToolStatus,
  type ServeWorkspaceToolsStatus,
  type ServeSessionContextUsageStatus,
  type ServeSessionStatsStatus,
  IDLE_HOOK_EVENTS,
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
} from '@qwen-code/acp-bridge/status';
import {
  CHILD_NOTIFICATIONS,
  GENERATED_UI_STATE_GET_METHOD,
  GENERATED_UI_STATE_SET_METHOD,
  MCP_APP_METHODS,
  PERMISSIONS_SET_RULES_METHOD,
  RESTRICTED_TURN_METHOD,
  SESSION_LOAD_UPDATES_METHOD,
  SESSION_SOURCES_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  isChannelAttendanceKeys,
  readChannelAttendance,
} from '@qwen-code/acp-protocol/child/channel-attendance.js';
import {
  META_KEYS,
  RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import type {
  SessionContextResult,
  SessionSupportedCommandsResult,
  WorkspacePreflightResult,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import type { WorkspaceExtensionsResult } from '@qwen-code/acp-protocol/child/families/extensions.js';
import type { BtwGenerationEvent } from '@qwen-code/acp-protocol/child/families/generation.js';
import type {
  SessionHooksResult,
  WorkspaceHooksResult,
} from '@qwen-code/acp-protocol/child/families/hooks.js';
import type { RuntimeMcpServerAddResult } from '@qwen-code/acp-protocol/child/families/mcp.js';
import type { WorkspaceProvidersResult } from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type { WorkspaceSkillsResult } from '@qwen-code/acp-protocol/child/families/skills.js';
import type {
  SessionTaskCancelResult,
  SessionWorkflowTaskActionResult,
} from '@qwen-code/acp-protocol/child/families/tasks.js';
import type { TurnSkillLeaseResult } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { subscribeModelRouteHealth } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  isValidExternalToolGuardDenialReason,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
  SHELL_EXECUTING_TOOL_NAMES,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  isReservedStandaloneSessionSourceType,
  parseSessionSource,
  SESSION_SOURCE_META_KEY,
} from '@qwen-code/acp-bridge/sessionSource';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../runtime/agent-session-source.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  clampActiveWorkIntervalMs,
  type ActiveWorkHoldV1,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  DAEMON_CHANNEL_DELIVERY_META_KEY,
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY,
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY,
  TURN_SKILL_LEASE_META_KEY,
  TURN_SKILL_LEASE_METHOD,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
  DAEMON_MODEL_PROMPT_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  DAEMON_SUBMITTED_PROMPT_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  DAEMON_PROMPT_SOURCE_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
  DESKTOP_PROJECT_CAPABILITY,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY,
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_HIDE_INHERITED_META_KEY,
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
  LOAD_REPLAY_VERSION,
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  getPromptCancelAbortReason,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND,
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  isValidTrustedModelPrompt,
  type ClientMcpOverWsRuntimeConfig,
  type BridgeConversationDirectoryExpectation,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { isModelRouteHealthRequested } from './model-route-health-capability.js';
import {
  buildLoadReplayMetaWithStaging,
  buildSessionTasksStatusForAgent,
  cleanupStagedReplayFile,
  parseSessionTranscriptParams,
  resolveTrustedSameHostStaging,
} from './session/same-host-replay-staging.js';
import {
  beginAcpBootstrapConfigProfiling,
  buildAndFreezeAcpStartupProfile,
  endAcpBootstrapConfigProfiling,
  markAcpStartup,
} from '../utils/acp-startup-profiler.js';
import { isValidServerName } from '../runtime/validate-server-name.js';
import { MAX_REMEMBER_CONTENT_BYTES } from '../runtime/workspace-memory-remember-constants.js';
import { computeCpuPercent } from '../runtime/cpu-percent.js';
import {
  collectContextData,
  formatContextUsageText,
} from '../ui/commands/contextCommand.js';
import type { HistoryItemContextUsage } from '../ui/types.js';
import { fireSessionDeleteHook } from '../hooks/session-delete-hook.js';
import * as initialCwd from './initial-cwd.js';
import {
  isCommandHookArgs,
  isNonBlankHookCommand,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  executeGeneration,
  GENERATION_MAX_PROMPT_BYTES,
  GENERATION_TIMEOUT_MS,
  parseWorkspaceGenerationOptions,
} from './generation.js';
import {
  executeBtwGeneration,
  BTW_STREAM_TIMEOUT_MS,
} from './btw-generation.js';

import {
  captureWorkflowWithLock,
  saveWorkflowCopy,
} from './workflow-capture.js';
import { readRunBudget, type RunBudget } from './workflow-run-budget.js';

type SessionOwnedWorkflowTool = {
  buildSessionOwnedBackground(
    params: Omit<WorkflowParams, 'run_in_background'>,
    workflowName?: string,
    budget?: RunBudget,
  ): {
    execute(signal: AbortSignal): Promise<WorkflowToolResult>;
  };
};

function isSessionOwnedWorkflowTool(
  value: unknown,
): value is SessionOwnedWorkflowTool {
  return (
    typeof value === 'object' &&
    value !== null &&
    'buildSessionOwnedBackground' in value &&
    typeof value.buildSessionOwnedBackground === 'function'
  );
}

/**
 * The run a `retry` or `rerun` starts from: a live registry entry, or the
 * snapshot of a run no registry holds any more.
 */
interface WorkflowRestartSource {
  runId: string;
  status: WorkflowStatus;
  script: string;
  scriptPath?: string;
  args: unknown;
  sourceRef?: WorkflowSourceRef;
  workflowName?: string;
}

/**
 * Start a session-owned run, reporting a rejected parameter as one.
 *
 * `buildSessionOwnedBackground` validates the call the way the tool would for
 * the model — a `sourceRef` that is not `{id, revision}`, an empty script —
 * and throws a plain `Error`. Left alone that reaches the caller as an
 * internal error, which reads as a daemon fault rather than the request
 * problem it is.
 */
async function startSessionOwnedWorkflow(
  tool: SessionOwnedWorkflowTool,
  params: Omit<WorkflowParams, 'run_in_background'>,
  workflowName: string | undefined,
  budget?: RunBudget,
): Promise<WorkflowToolResult> {
  let invocation;
  try {
    invocation = tool.buildSessionOwnedBackground(
      params,
      workflowName,
      ...(budget ? [budget] : []),
    );
  } catch (error) {
    throw RequestError.invalidParams(
      { errorKind: 'workflow_invalid_params' },
      error instanceof Error ? error.message : String(error),
    );
  }
  let result: WorkflowToolResult;
  try {
    result = await invocation.execute(new AbortController().signal);
  } catch (error) {
    // A retry resumes its run's journal, and the runner refuses one with no
    // journal to replay. That is the run's state, not a fault here, and a
    // rerun is what answers it.
    if (error instanceof WorkflowJournalUnavailableError) {
      debugLogger.debug(error.message);
      throw RequestError.invalidParams(
        { errorKind: 'workflow_journal_unavailable' },
        error.reason === 'missing'
          ? `Workflow run ${error.runId} has no journal on disk, so a retry has nothing to resume; rerun it to start it from the beginning.`
          : `The journal of workflow run ${error.runId} could not be read, so a retry cannot resume it; rerun it to start it from the beginning.`,
      );
    }
    // The run is recorded as running again before it registers, because a
    // retry from history refuses a run whose checkpoint is still there. When
    // that record cannot be written the resume does not start, and the
    // caller is told so rather than being handed a daemon fault.
    if (error instanceof WorkflowCheckpointUnwritableError) {
      debugLogger.debug(error.message);
      throw RequestError.invalidParams(
        { errorKind: 'workflow_not_recorded' },
        error.message,
      );
    }
    throw error;
  }
  if (result.error?.type === ToolErrorType.INVALID_TOOL_PARAMS) {
    throw RequestError.invalidParams(
      { errorKind: 'workflow_invalid_params' },
      result.error.message,
    );
  }
  return result;
}

const debugLogger = createDebugLogger('ACP_AGENT');
const QWEN_ACP_LOCAL_READ_ROOTS_ENV = 'QWEN_ACP_LOCAL_READ_ROOTS';
const POSIX_TMP_LOCAL_READ_ROOT = '/tmp';
// Must be less than SESSION_BTW_TIMEOUT_MS (60s) in bridge.ts so the child
// aborts before the bridge's backstop timer fires.
const BTW_CHILD_TIMEOUT_MS = 55_000;
const MCP_OAUTH_START_TIMEOUT_MS = 30_000;
const SESSION_DRAIN_TIMEOUT_MS = 30_000;
const SESSION_ID_RE = /^[0-9a-fA-F-]{32,36}$/;
// Must be less than WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS (300s) in bridge.ts.
const WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS = 295_000;

function currentGoalSnapshot(
  config: Config,
  runtime?: GoalRuntime,
): GoalSnapshotV2 {
  try {
    return (runtime ?? config.getGoalRuntime()).getSnapshot();
  } catch {
    return emptyGoalSnapshot();
  }
}

function mapGoalControlError(
  error: unknown,
  config: Config,
  runtime?: GoalRuntime,
): RequestError {
  if (error instanceof GoalConflictError) {
    return new RequestError(-32009, error.message, {
      errorKind: 'goal_conflict',
      current: error.current,
    });
  }
  if (error instanceof GoalInvalidTransitionError) {
    return new RequestError(-32009, error.message, {
      errorKind: 'goal_invalid_transition',
      current: error.current,
    });
  }
  return new RequestError(
    -32603,
    error instanceof Error ? error.message : 'Goal persistence failed',
    {
      errorKind: 'goal_persist_failed',
      current: currentGoalSnapshot(config, runtime),
    },
  );
}

async function dispatchGoalControl(
  config: Config,
  request: GoalControlRequest,
): Promise<GoalStateResponse> {
  const requiresTrustedWorkspace =
    request.action === 'create' ||
    request.action === 'replace' ||
    request.action === 'edit' ||
    request.action === 'resume';
  if (requiresTrustedWorkspace && !config.isTrustedFolder()) {
    throw new RequestError(-32003, 'Workspace is not trusted.', {
      errorKind: 'untrusted_workspace',
      httpStatus: 403,
    });
  }
  let runtime: GoalRuntime | undefined;
  try {
    runtime = await config.getGoalRuntimeReady();
    return await runtime.dispatch(request);
  } catch (error) {
    throw mapGoalControlError(error, config, runtime);
  }
}

const TURN_STATUS_SCAN_PAGE_LIMIT = 500;
const TURN_STATUS_SCAN_MAX_PAGES = 10;

async function findSettledTurnResult(
  reader: SessionTranscriptReader,
  sessionId: string,
  promptId: string | undefined,
  workspaceCwd: string,
): Promise<TurnResultRecordPayload | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < TURN_STATUS_SCAN_MAX_PAGES; page++) {
    const result = await reader.readPage(sessionId, {
      ...(cursor !== undefined
        ? { cursor }
        : { direction: 'backward' as const }),
      limit: TURN_STATUS_SCAN_PAGE_LIMIT,
      maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    });
    for (let i = result.records.length - 1; i >= 0; i--) {
      const record = result.records[i]!;
      if (record.type !== 'system' || record.subtype !== 'turn_result') {
        continue;
      }
      const payload = record.systemPayload;
      if (!isTurnResultRecordPayload(payload)) continue;
      if (promptId === undefined || payload.promptId === promptId) {
        return payload;
      }
    }
    if (!result.hasMore || result.nextCursorState === undefined) {
      return undefined;
    }
    cursor = encodeSessionTranscriptCursor(
      result.nextCursorState,
      workspaceCwd,
    );
  }
  return undefined;
}

// Session start/restore profiler lives in ./acp-session-start-profiler.ts.

function workspaceMemoryErrorData(
  code: string,
  diagnostics: { details?: string },
): { errorKind: string; details?: string } {
  return {
    errorKind: code,
    ...(diagnostics.details ? { details: diagnostics.details } : {}),
  };
}

const SESSION_WRITER_MESSAGES = {
  session_writer_conflict:
    'This session is already open in another Qwen process.',
  session_writer_lost: 'Write ownership for this session was lost.',
  session_transcript_changed:
    'The session transcript changed outside its active writer.',
  session_writer_unavailable: 'Session write ownership could not be verified.',
} as const;

/**
 * The client-safe shape of a quarantine reason: a sweep error's own message
 * carries absolute server paths and live pgids, neither of which belongs on
 * the daemon's error surface, so the refusal names the ledger's basename and
 * the count it could not prove. The full reason stays in the daemon log.
 */
function managedQuarantineSummary(reason: Error): string {
  const failures = reason instanceof AggregateError ? reason.errors : [reason];
  const named = failures.filter(isUnprovenSweepReport);
  if (named.length === 0) {
    // Nothing named a ledger or a group: a sweep-level condition (an
    // unlistable directory, a transient carry), not a ledger the client
    // could look at.
    return 'a sweep of its Runtime ledgers did not prove the stop';
  }
  const entries = named
    .filter((failure) => failure.remaining.length > 0)
    .map(
      (failure) =>
        `${path.basename(failure.workFile)}: ${failure.remaining.length} process group(s) not proven stopped`,
    );
  if (named.some((failure) => failure.remaining.length === 0)) {
    // An unreadable ledger in the same batch erases nothing: the entries
    // the sweep did name still carry their basename and count.
    entries.push('a ledger it could not read held the unproven stop');
  }
  return entries.join('; ');
}

function getSessionWriterError(error: unknown):
  | {
      rpcCode: number;
      errorKind: keyof typeof SESSION_WRITER_RPC_CODES;
      message: string;
    }
  | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as Record<string, unknown>;
  const errorKind = candidate['errorKind'];
  if (
    typeof errorKind !== 'string' ||
    !(errorKind in SESSION_WRITER_RPC_CODES)
  ) {
    return undefined;
  }
  const typedKind = errorKind as keyof typeof SESSION_WRITER_RPC_CODES;
  if (candidate['rpcCode'] !== SESSION_WRITER_RPC_CODES[typedKind]) {
    return undefined;
  }
  return {
    rpcCode: SESSION_WRITER_RPC_CODES[typedKind],
    errorKind: typedKind,
    message: SESSION_WRITER_MESSAGES[typedKind],
  };
}

function mapSessionWriterRequestError(error: unknown): unknown {
  const writerError = getSessionWriterError(error);
  return writerError
    ? new RequestError(writerError.rpcCode, writerError.message, {
        errorKind: writerError.errorKind,
      })
    : error;
}

async function shutdownSessionConfig(config: Config): Promise<void> {
  await config.shutdown({ shutdownTelemetry: false });
  if (config.hasSessionWriteOwnership()) {
    throw new SessionWriterUnavailableError();
  }
}

async function waitForSessionDrain(
  operation: Promise<void>,
  timeoutMs: number,
  kind: 'close' | 'restore',
  displayTimeoutMs?: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `Session ${kind} timed out after ${displayTimeoutMs ?? timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    timer.unref();
  });
  try {
    await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function beginSessionCloseAfterCurrentGate(
  session: Session,
  timeoutMs: number,
  mode?: 'user' | 'gate',
): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const releaseGate = session.beginCloseIfAvailable(mode);
    if (releaseGate) return releaseGate;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Session close timed out after ${timeoutMs}ms`);
    }
    await waitForSessionDrain(
      session.waitForCloseGateToRelease(),
      remainingMs,
      'close',
    );
  }
}

const logWorkspaceMemoryExtractionError =
  createWorkspaceMemoryExtractionErrorLogger(debugLogger);

function parseAcpLocalReadRootsEnv(
  raw = process.env[QWEN_ACP_LOCAL_READ_ROOTS_ENV],
): string[] {
  if (!raw) return [];

  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}

function defaultAcpOnlyLocalReadRoots(): string[] {
  return process.platform === 'win32' ? [] : [POSIX_TMP_LOCAL_READ_ROOT];
}

function buildAcpLocalReadRoots(config: Config): string[] {
  return [
    // SYNC: The first group mirrors ReadFileTool's default allowed local roots,
    // including auto-memory roots. The ACP-only additions below expand only
    // local read fallback, not read_file's default permission.
    config.storage.getProjectTempDir(),
    path.join(config.storage.getProjectDir(), 'subagents'),
    path.join(config.getSessionRuntimeBaseDir(), 'tmp'),
    config.getProjectAutoMemoryRoot?.() ??
      getAutoMemoryRoot(config.getTargetDir()),
    getUserAutoMemoryRoot(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    // Saved plan files (see ReadFileTool.getDefaultPermission for why the
    // plans dir must be readable without a confirmation prompt).
    config.getPlansDir(),
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: resume journals, run snapshots, and persisted
    // inline scripts named by workflow results and notifications.
    config.storage.getWorkflowRunsDir(),
    ...defaultAcpOnlyLocalReadRoots(),
    ...parseAcpLocalReadRootsEnv(),
  ];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSessionArtifactEventPayload(
  payload: unknown,
  expectedSessionId: string,
): SessionArtifactEventRecordPayload {
  const record = parseSessionArtifactBasePayload(payload, expectedSessionId);
  const warnings: string[] = [];
  const normalized = normalizeEventPayload(record, warnings);
  if (
    !normalized ||
    warnings.length > 0 ||
    normalized.changes.length !== (record['changes'] as unknown[]).length
  ) {
    throw invalidArtifactPersistPayload();
  }
  return normalized;
}

function parseSessionArtifactSnapshotPayload(
  payload: unknown,
  expectedSessionId: string,
): SessionArtifactSnapshotRecordPayload {
  const record = parseSessionArtifactBasePayload(payload, expectedSessionId);
  const warnings: string[] = [];
  const normalized = normalizeSnapshotPayload(record, warnings);
  if (
    !normalized ||
    warnings.length > 0 ||
    normalized.artifacts.length !== (record['artifacts'] as unknown[]).length
  ) {
    throw invalidArtifactPersistPayload();
  }
  return normalized;
}

function parseSessionArtifactBasePayload(
  payload: unknown,
  expectedSessionId: string,
): Record<string, unknown> {
  if (!isObjectRecord(payload)) {
    throw invalidArtifactPersistPayload();
  }
  if (
    payload['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION ||
    payload['sessionId'] !== expectedSessionId ||
    !Number.isSafeInteger(payload['sequence']) ||
    (payload['sequence'] as number) < 0 ||
    typeof payload['recordedAt'] !== 'string' ||
    payload['recordedAt'].length === 0
  ) {
    throw invalidArtifactPersistPayload();
  }
  return payload;
}

function invalidArtifactPersistPayload(): Error {
  return RequestError.invalidParams(
    undefined,
    'Invalid or missing artifact persist payload',
  );
}

function isBulkLoadReplayRequest(params: LoadSessionRequest): boolean {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  return meta?.[LOAD_REPLAY_MODE_META_KEY] === LOAD_REPLAY_BULK_MODE;
}

function shouldHideInheritedHistory(params: LoadSessionRequest): boolean {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  return meta?.[LOAD_REPLAY_HIDE_INHERITED_META_KEY] === true;
}

function loadRestoreOptions(
  params: LoadSessionRequest,
): SelectiveSessionRestoreOptions {
  const hideInheritedHistory = shouldHideInheritedHistory(params);
  const limit = isBulkLoadReplayRequest(params)
    ? getLoadReplayPageSize(params)
    : undefined;
  const options = {
    replay:
      limit === undefined
        ? ({ kind: 'all', hideInheritedHistory } as const)
        : ({ kind: 'recent', limit, hideInheritedHistory } as const),
  };
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  const promptReconciliation = meta?.[SESSION_PROMPT_RECONCILIATION_META_KEY];
  return {
    ...options,
    ...(isSessionPromptReconciliationTarget(promptReconciliation)
      ? { promptReconciliation }
      : {}),
  };
}

const RESUME_RESTORE_OPTIONS: SelectiveSessionRestoreOptions = {
  replay: { kind: 'none' },
};

/**
 * A paired Bridge names the engine it selected; a host executes only its own
 * engine, so any other selection is refused before session work. A Managed
 * host serves only its paired Bridge, which always names the engine.
 */
function requestedExecutionEngine(
  meta: Record<string, unknown> | null | undefined,
  sessionId: string | undefined,
  hostEngine: SessionExecutionEngine,
): SessionExecutionEngine | undefined {
  const engine = meta?.[SESSION_EXECUTION_ENGINE_META_KEY];
  if (engine === hostEngine) return hostEngine;
  if (hostEngine === 'legacy' && engine === undefined) return undefined;
  throw new RequestError(
    -32024,
    `This ACP host only executes ${hostEngine} sessions.`,
    {
      errorKind: 'session_execution_engine_unavailable',
      ...(sessionId !== undefined ? { sessionId } : {}),
    },
  );
}

function withExecutionEngineReceipt<
  T extends { _meta?: Record<string, unknown> | null },
>(response: T, engine: SessionExecutionEngine | undefined): T {
  if (engine === undefined) return response;
  return {
    ...response,
    _meta: { ...response._meta, [SESSION_EXECUTION_ENGINE_META_KEY]: engine },
  };
}

function mapSessionExecutionEngineRequestError(
  error: SessionExecutionEngineError,
  sessionId: string | undefined,
): RequestError {
  return new RequestError(-32024, error.message, {
    errorKind: error.errorKind,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
}

function mapSessionRestoreRequestError(
  error: unknown,
  sessionId: string,
): unknown {
  const mappedWriterError = mapSessionWriterRequestError(error);
  if (mappedWriterError !== error) return mappedWriterError;
  if (error instanceof SessionExecutionEngineError) {
    return mapSessionExecutionEngineRequestError(error, sessionId);
  }
  if (error instanceof SessionTranscriptSnapshotUnavailableError) {
    return new RequestError(-32010, error.message, {
      errorKind: 'transcript_snapshot_unavailable',
      sessionId,
    });
  }
  if (error instanceof SessionTranscriptTooLargeError) {
    return new RequestError(-32011, error.message, {
      errorKind: 'transcript_too_large',
      sessionId,
      snapshotSize: error.snapshotSize,
      maxBytes: error.maxBytes,
      ...(error.dimension !== 'snapshot' ? { dimension: error.dimension } : {}),
      ...(error.measuredBytes !== undefined
        ? { measuredBytes: error.measuredBytes }
        : {}),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    });
  }
  if (error instanceof SessionTranscriptPageTooLargeError) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.envelope_limit_reason',
      'bytes',
    );
    return new RequestError(-32012, error.message, {
      errorKind: 'transcript_page_too_large',
      sessionId,
      pageBytes: error.pageBytes,
      maxBytes: error.maxBytes,
    });
  }
  if (error instanceof HistoryReplayLimitError) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.envelope_limit_reason',
      error.reason,
    );
    return new RequestError(-32012, error.message, {
      errorKind: 'transcript_page_too_large',
      sessionId,
      reason: error.reason,
      observed: error.observed,
      limit: error.limit,
    });
  }
  return error;
}

function assertLoadResponseFitsFrame(
  sessionId: string,
  response: LoadSessionResponse,
): void {
  const frameBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
  const limit =
    DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - LOAD_RESPONSE_FRAME_MARGIN_BYTES;
  if (frameBytes > limit) {
    throw new HistoryReplayLimitError(sessionId, 'bytes', frameBytes, limit);
  }
}

function replayGoalBootstrap(
  projection:
    | SessionRestoreProjection
    | SessionLiveRestoreProjection
    | undefined,
): ReturnType<typeof HistoryReplayer.v2GoalBootstrap> {
  if (projection && !('runtime' in projection)) {
    const sourceUuid = projection.goalRecoverySourceUuid;
    if (!sourceUuid) return undefined;
    if (
      projection.replay?.records.some((record) => record.uuid === sourceUuid)
    ) {
      return undefined;
    }
    const replay = projection.replay?.replay;
    if (isObjectRecord(replay)) {
      const bootstrap = HistoryReplayer.v2GoalBootstrap(
        replay['goalState'],
        replay['goalCause'],
      );
      if (bootstrap) return bootstrap;
    }
    const sourceRecord = projection.goalRecords?.find(
      (record) => record.uuid === sourceUuid,
    );
    if (sourceRecord?.subtype === 'goal_state') {
      const payload = isObjectRecord(sourceRecord.systemPayload)
        ? sourceRecord.systemPayload
        : undefined;
      return HistoryReplayer.v2GoalBootstrap(
        payload?.['snapshot'],
        payload?.['cause'],
      );
    }
    return undefined;
  }
  const sourceUuid = projection?.replay?.goalRecoverySourceUuid;
  if (!projection?.replay || !sourceUuid) return undefined;
  if (projection.replay.records.some((record) => record.uuid === sourceUuid)) {
    return undefined;
  }
  const goalBootstrapRecords = projection.replay.goalBootstrapRecords ?? [];
  const sourceRecord = goalBootstrapRecords.find(
    (record) => record.uuid === sourceUuid,
  );
  if (sourceRecord?.subtype === 'goal_state') {
    const payload = isObjectRecord(sourceRecord.systemPayload)
      ? sourceRecord.systemPayload
      : undefined;
    return HistoryReplayer.v2GoalBootstrap(
      payload?.['snapshot'],
      payload?.['cause'],
    );
  }
  return undefined;
}

function replayInitialGoalState(
  projection: SessionRestoreProjection | undefined,
): {
  initialGoalState?: NonNullable<
    Parameters<HistoryReplayer['replay']>[2]
  >['initialGoalState'];
  initialGoalCause?: NonNullable<
    Parameters<HistoryReplayer['replay']>[2]
  >['initialGoalCause'];
} {
  const replay = projection?.replay?.replay;
  if (!isObjectRecord(replay)) return {};
  const initialGoalState = parseGoalSnapshotV2(replay['goalState']);
  const initialGoalCause = parseGoalStateCause(replay['goalCause']);
  return {
    ...(initialGoalState ? { initialGoalState } : {}),
    ...(initialGoalCause ? { initialGoalCause } : {}),
  };
}

export function selectVisibleHistoryRecords(
  records: ChatRecord[],
  hideInheritedHistory: boolean,
): ChatRecord[] {
  const sourceBoundary = records.findIndex(
    (record) =>
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task',
  );
  // A persisted side-task source boundary is authoritative for every replay;
  // callers cannot opt inherited parent history back into that child session.
  if (sourceBoundary >= 0) {
    return records
      .slice(sourceBoundary)
      .filter((record) => record.forkedFrom === undefined);
  }
  return hideInheritedHistory
    ? records.filter((record) => record.forkedFrom === undefined)
    : records;
}

interface SessionSource {
  sourceType: string;
  sourceId?: string;
  daemonOwnedStandaloneCreation?: true;
}

function getSessionSource(params: {
  _meta?: unknown;
}): SessionSource | undefined {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  const value = meta?.[SESSION_SOURCE_META_KEY];
  if (!isObjectRecord(value) || typeof value['sourceType'] !== 'string') {
    return undefined;
  }
  return {
    sourceType: value['sourceType'],
    ...(typeof value['sourceId'] === 'string'
      ? { sourceId: value['sourceId'] }
      : {}),
    ...(value[DAEMON_OWNED_STANDALONE_CREATION_KEY] === true
      ? { daemonOwnedStandaloneCreation: true }
      : {}),
  };
}

function getLoadReplayPageSize(params: LoadSessionRequest): number | undefined {
  const meta = isObjectRecord(params._meta) ? params._meta : undefined;
  const value = meta?.[LOAD_REPLAY_PAGE_SIZE_META_KEY];
  if (value === undefined) return undefined;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid load replay page size; expected 1..${SESSION_TRANSCRIPT_MAX_LIMIT}`,
    );
  }
  return value as number;
}

function normalizeRequestedBranchName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}
function createHiddenWorkspaceMemoryConfig(config: Config): Config {
  return new Proxy(config, {
    get(target, prop) {
      if (prop === 'getChatRecordingService') {
        return () => undefined;
      }
      if (prop === 'getTranscriptPath') {
        return () => '';
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function collapseForkDirective(directive: string, maxLength: number): string {
  const oneLine = directive.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, maxLength - 3)}…`
    : oneLine;
}

function deriveForkDescription(directive: string): string {
  return collapseForkDirective(directive, 60);
}

function truncateForkDirectiveForHistory(directive: string): string {
  return collapseForkDirective(directive, 200);
}

function hasFailedDisplayStatus(
  display: unknown,
): display is { status: 'failed' } {
  return (
    display !== null &&
    typeof display === 'object' &&
    'status' in display &&
    (display as { status?: unknown }).status === 'failed'
  );
}
/**
 * Env-var candidates per auth method, used by `buildAuthPreflightCell` for
 * a side-effect-free presence check. Mirrors `AUTH_ENV_MAPPINGS` from
 * `core/src/models/constants.ts` (which isn't on the public package
 * surface). Keep in sync if a new provider is added there. Any auth method
 * not listed here surfaces as `status: 'unknown'` on the cell rather than
 * a false `auth_env_error` — full validation happens at session start.
 *
 * Drift detection: `AUTH_PREFLIGHT_AUDITED_AUTH_TYPES` below lists every
 * `AuthType` enum value that has been triaged for this map (either keyed
 * here, or explicitly waived for non-env-based auth like qwen-oauth). The
 * paired test `AUTH_PREFLIGHT_AUDITED_AUTH_TYPES covers every AuthType`
 * walks the public enum and fails CI when core adds a new auth method
 * without a deliberate decision here.
 */
export const AUTH_PREFLIGHT_ENV_KEYS: Readonly<
  Record<string, readonly string[]>
> = {
  openai: ['OPENAI_API_KEY'],
  'openai-responses': ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  gemini: ['GEMINI_API_KEY'],
  'vertex-ai': ['GOOGLE_API_KEY'],
};

/**
 * Auth methods deliberately not env-keyed (e.g. OAuth-based, credential
 * file). Listed here so the drift test recognizes them as triaged-but-
 * waived rather than a missing entry.
 */
export const AUTH_PREFLIGHT_WAIVED_AUTH_TYPES: ReadonlySet<string> = new Set([
  'qwen-oauth',
  'qwen-subscription',
]);

type QwenMemorySettings = {
  enableManagedAutoMemory: boolean;
  enableManagedAutoDream: boolean;
  enableAutoSkill: boolean;
  autoSkillConfirm: boolean;
  enableTeamMemory: boolean;
  enableTeamMemorySync: boolean;
};

type QwenMemoryPaths = {
  userMemoryFile: string;
  projectMemoryFile: string;
  autoMemoryDir: string;
};

type QwenSettingsScope = 'user' | 'workspace';
type QwenSettingValue = string | number | boolean | string[] | undefined;
type QwenMcpTransport = 'stdio' | 'http' | 'sse';
type QwenHookEvent = HookEventName;

type QwenCoreSettingKey =
  | 'model.name'
  | 'fastModel'
  | 'general.outputLanguage'
  | 'general.language'
  | 'tools.approvalMode'
  | 'general.vimMode'
  | 'general.enableAutoUpdate'
  | 'general.showSessionRecap'
  | 'general.sessionRecapAwayThresholdMinutes'
  | 'general.terminalBell'
  | 'general.notificationMode'
  | 'general.gitCoAuthor.commit'
  | 'general.gitCoAuthor.pr'
  | 'general.defaultFileEncoding'
  | 'context.fileFiltering.respectGitIgnore'
  | 'context.fileFiltering.respectQwenIgnore'
  | 'context.fileFiltering.enableFuzzySearch'
  | 'memory.enableManagedAutoMemory'
  | 'memory.enableManagedAutoDream'
  | 'memory.enableAutoSkill'
  | 'memory.autoSkillConfirm'
  | 'memory.enableTeamMemory'
  | 'memory.enableTeamMemorySync'
  | 'disableAllHooks';

type QwenMcpServerConfig = {
  transport: QwenMcpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  httpUrl?: string;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  versionNegotiation?: 'auto' | 'legacy';
  appResourceMaxBytes?: number;
  appResourceTimeoutMs?: number;
  trust?: boolean;
  description?: string;
  includeTools?: string[];
  excludeTools?: string[];
  extensionName?: string;
};

const QWEN_CORE_SETTING_DEFINITIONS = {
  'model.name': { type: 'string' },
  fastModel: { type: 'string' },
  'general.outputLanguage': { type: 'string' },
  'general.language': { type: 'string' },
  'tools.approvalMode': {
    type: 'enum',
    values: APPROVAL_MODES,
  },
  'general.vimMode': { type: 'boolean' },
  'general.enableAutoUpdate': { type: 'boolean' },
  'general.showSessionRecap': { type: 'boolean' },
  'general.sessionRecapAwayThresholdMinutes': { type: 'number', min: 1 },
  'general.terminalBell': { type: 'boolean' },
  'general.notificationMode': {
    type: 'enum',
    values: ['all', 'task-complete'],
  },
  'general.gitCoAuthor.commit': { type: 'boolean' },
  'general.gitCoAuthor.pr': { type: 'boolean' },
  'general.defaultFileEncoding': {
    type: 'enum',
    values: ['utf-8', 'utf-8-bom'],
  },
  'context.fileFiltering.respectGitIgnore': { type: 'boolean' },
  'context.fileFiltering.respectQwenIgnore': { type: 'boolean' },
  'context.fileFiltering.enableFuzzySearch': { type: 'boolean' },
  'memory.enableManagedAutoMemory': { type: 'boolean' },
  'memory.enableManagedAutoDream': { type: 'boolean' },
  'memory.enableAutoSkill': { type: 'boolean' },
  'memory.autoSkillConfirm': { type: 'boolean' },
  'memory.enableTeamMemory': { type: 'boolean' },
  'memory.enableTeamMemorySync': { type: 'boolean' },
  disableAllHooks: { type: 'boolean' },
} as const satisfies Record<
  QwenCoreSettingKey,
  {
    type: 'string' | 'number' | 'boolean' | 'enum';
    min?: number;
    values?: readonly string[];
  }
>;

const QWEN_CORE_SETTING_KEYS = Object.keys(
  QWEN_CORE_SETTING_DEFINITIONS,
) as QwenCoreSettingKey[];

const QWEN_HOOK_EVENTS = Object.values(HookEventName) as QwenHookEvent[];

const DEFAULT_QWEN_MEMORY_SETTINGS: QwenMemorySettings = {
  enableManagedAutoMemory: true,
  enableManagedAutoDream: true,
  enableAutoSkill: false,
  autoSkillConfirm: true,
  enableTeamMemory: false,
  enableTeamMemorySync: false,
};

const QWEN_MEMORY_SETTING_KEYS = [
  'enableManagedAutoMemory',
  'enableManagedAutoDream',
  'enableAutoSkill',
  'autoSkillConfirm',
  'enableTeamMemory',
  'enableTeamMemorySync',
] as const satisfies ReadonlyArray<keyof QwenMemorySettings>;

function normalizeQwenMemorySettings(value: unknown): QwenMemorySettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_QWEN_MEMORY_SETTINGS };
  }

  const record = value as Record<string, unknown>;
  return {
    enableManagedAutoMemory:
      typeof record['enableManagedAutoMemory'] === 'boolean'
        ? record['enableManagedAutoMemory']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableManagedAutoMemory,
    enableManagedAutoDream:
      typeof record['enableManagedAutoDream'] === 'boolean'
        ? record['enableManagedAutoDream']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableManagedAutoDream,
    enableAutoSkill:
      typeof record['enableAutoSkill'] === 'boolean'
        ? record['enableAutoSkill']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableAutoSkill,
    autoSkillConfirm:
      typeof record['autoSkillConfirm'] === 'boolean'
        ? record['autoSkillConfirm']
        : DEFAULT_QWEN_MEMORY_SETTINGS.autoSkillConfirm,
    enableTeamMemory:
      typeof record['enableTeamMemory'] === 'boolean'
        ? record['enableTeamMemory']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableTeamMemory,
    enableTeamMemorySync:
      typeof record['enableTeamMemorySync'] === 'boolean'
        ? record['enableTeamMemorySync']
        : DEFAULT_QWEN_MEMORY_SETTINGS.enableTeamMemorySync,
  };
}

function toRecord(value: unknown): Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRequiredString(value: unknown, fieldName: string): string {
  const stringValue = readOptionalString(value, fieldName);
  if (!stringValue) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing ${fieldName}`,
    );
  }
  return stringValue;
}

function readStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string[]`,
    );
  }
  return Array.from(
    new Set(
      value
        .map((item) => {
          if (typeof item !== 'string') {
            throw RequestError.invalidParams(
              undefined,
              `Invalid ${fieldName}: expected string[]`,
            );
          }
          return item.trim();
        })
        .filter(Boolean),
    ),
  );
}

function readPositiveNumber(
  value: unknown,
  fieldName: string,
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected positive number`,
    );
  }
  return value;
}

function readProviderAdvancedConfig(
  value: unknown,
): ProviderSetupInputs['advancedConfig'] | undefined {
  if (value === undefined || value === null) return undefined;
  const record = toRecord(value);
  if (
    record['enableThinking'] !== undefined &&
    typeof record['enableThinking'] !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid advancedConfig.enableThinking: expected boolean',
    );
  }
  const multimodalRecord = toRecord(record['multimodal']);
  const multimodal: NonNullable<
    ProviderSetupInputs['advancedConfig']
  >['multimodal'] = {};
  for (const key of ['image', 'video', 'audio', 'pdf'] as const) {
    const flag = multimodalRecord[key];
    if (flag !== undefined) {
      if (typeof flag !== 'boolean') {
        throw RequestError.invalidParams(
          undefined,
          `Invalid advancedConfig.multimodal.${key}: expected boolean`,
        );
      }
      multimodal[key] = flag;
    }
  }
  const contextWindowSize = readPositiveNumber(
    record['contextWindowSize'],
    'advancedConfig.contextWindowSize',
  );
  const maxTokens = readPositiveNumber(
    record['maxTokens'],
    'advancedConfig.maxTokens',
  );

  const advancedConfig: NonNullable<ProviderSetupInputs['advancedConfig']> = {
    ...(typeof record['enableThinking'] === 'boolean'
      ? { enableThinking: record['enableThinking'] }
      : {}),
    ...(Object.keys(multimodal).length > 0 ? { multimodal } : {}),
    ...(contextWindowSize ? { contextWindowSize } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  };

  return Object.keys(advancedConfig).length > 0 ? advancedConfig : undefined;
}

function resolveProviderDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (typeof config.documentationUrl === 'string') {
    return config.documentationUrl;
  }
  if (typeof config.documentationUrl === 'function') {
    try {
      return config.documentationUrl(baseUrl);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readSettingsEnv(
  settings: LoadedSettings,
  envKey: string | undefined,
): string | undefined {
  if (!envKey) return undefined;
  const env = toRecord((settings.merged as Record<string, unknown>)['env']);
  const value = env[envKey];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveProviderEnvKey(
  config: ProviderConfig,
  protocol: ProviderConfig['protocol'],
  baseUrl: string,
): string | undefined {
  try {
    return typeof config.envKey === 'function'
      ? config.envKey(protocol, baseUrl)
      : config.envKey;
  } catch {
    return undefined;
  }
}

function readExistingAdvancedConfig(
  model: ProviderModelConfig | undefined,
): Record<string, unknown> | undefined {
  const generationConfig = toRecord(model?.generationConfig);
  const extraBody = toRecord(generationConfig['extra_body']);
  const advancedConfig: Record<string, unknown> = {};
  if (typeof extraBody['enable_thinking'] === 'boolean') {
    advancedConfig['enableThinking'] = extraBody['enable_thinking'];
  }
  if (typeof generationConfig['contextWindowSize'] === 'number') {
    advancedConfig['contextWindowSize'] = generationConfig['contextWindowSize'];
  }
  return Object.keys(advancedConfig).length > 0 ? advancedConfig : undefined;
}

function readExistingProviderConfig(
  config: ProviderConfig,
  settings: LoadedSettings,
): Record<string, unknown> | undefined {
  const existing = findExistingProviderModels(
    config,
    (settings.merged as Record<string, unknown>)['modelProviders'] as
      | Record<string, unknown>
      | undefined,
    settings.merged.providerProtocol,
    {
      authType: settings.merged.security?.auth?.selectedType,
      id: settings.merged.model?.name,
      baseUrl: settings.merged.model?.baseUrl,
    },
  );
  const firstModel = existing?.models[0];
  const protocol = existing?.protocol ?? config.protocol;
  const baseUrl =
    typeof firstModel?.baseUrl === 'string'
      ? firstModel.baseUrl
      : resolveBaseUrl(config);
  const envKey =
    typeof firstModel?.envKey === 'string'
      ? firstModel.envKey
      : resolveProviderEnvKey(config, protocol, baseUrl);
  const apiKey = readSettingsEnv(settings, envKey);
  const hasExistingConfig = !!apiKey || !!existing;

  if (!hasExistingConfig) return undefined;

  const advancedConfig = readExistingAdvancedConfig(firstModel);

  return {
    protocol:
      protocol === AuthType.USE_OPENAI_RESPONSES
        ? AuthType.USE_OPENAI
        : protocol,
    ...(protocol === AuthType.USE_OPENAI ||
    protocol === AuthType.USE_OPENAI_RESPONSES
      ? {
          wireApi:
            firstModel?.wireApi ??
            (protocol === AuthType.USE_OPENAI_RESPONSES
              ? 'responses'
              : 'chat-completions'),
        }
      : {}),
    baseUrl: sanitizeProviderBaseUrl(baseUrl),
    // Never serialize the raw secret over the ACP wire. Expose only whether a
    // key is stored; the client can omit `apiKey` on connect to keep it.
    ...(apiKey ? { hasApiKey: true } : {}),
    ...(existing
      ? {
          modelIds: existing.models
            .filter(
              (model) =>
                model.baseUrl === firstModel?.baseUrl &&
                model.envKey === firstModel?.envKey,
            )
            .map((model) => model.id),
        }
      : {}),
    ...(advancedConfig ? { advancedConfig } : {}),
  };
}

// Resolves the raw, stored API key for a provider for server-side use only
// (never serialized to the client). Used so `qwen/providers/connect` can keep
// the existing key when the client updates other fields without resubmitting it.
function resolveExistingProviderApiKey(
  config: ProviderConfig,
  settings: LoadedSettings,
  protocol: ProviderConfig['protocol'],
  baseUrl: string,
  modelIds: string[],
): string | undefined {
  const ownsModel = resolveOwnsModel(config);
  const canonicalProtocol =
    protocol === AuthType.USE_OPENAI_RESPONSES ? AuthType.USE_OPENAI : protocol;
  const candidates = getModelsForProviderProtocol(
    settings.merged.modelProviders,
    canonicalProtocol,
    settings.merged.providerProtocol,
  ).filter(
    (model) =>
      model.baseUrl === baseUrl &&
      model.envKey &&
      (ownsModel?.(model) || config.mergeModelsByIdentity) &&
      modelIds.includes(model.id) &&
      tryResolveModelProtocol(canonicalProtocol, model) === protocol,
  );
  // Keep the first entry per model id (scan order) so this resolver agrees
  // with buildInstallPlan's first-wins identity match.
  const matched = candidates.filter(
    (model, index) =>
      candidates.findIndex((entry) => entry.id === model.id) === index,
  );
  // Service-role models (imageOnly/voiceOnly) carry their own suffixed env key,
  // so a reconnect reads the key of the conversation model being connected and
  // only falls back to service entries when no conversation model matched.
  const conversation = matched.filter(
    (model) =>
      !model.videoOnly &&
      !model.imageOnly &&
      !model.voiceOnly &&
      !model.realtimeOnly,
  );
  if (
    !conversation.length &&
    modelIds.some((id) => !matched.some((model) => model.id === id))
  ) {
    return readSettingsEnv(
      settings,
      resolveProviderEnvKey(config, canonicalProtocol, baseUrl),
    );
  }
  const keys = new Set(
    (conversation.length ? conversation : matched).map((model) => model.envKey),
  );
  if (keys.size === 1) return readSettingsEnv(settings, [...keys][0]);
  if (keys.size > 1) return undefined;
  return readSettingsEnv(
    settings,
    resolveProviderEnvKey(config, canonicalProtocol, baseUrl),
  );
}

function serializeProviderConfig(
  config: ProviderConfig,
  settings: LoadedSettings,
): Record<string, unknown> {
  const defaultProtocol = config.protocolOptions?.[0] ?? config.protocol;
  const defaultBaseUrl =
    config.baseUrl === undefined
      ? getDefaultBaseUrlForProtocol(defaultProtocol)
      : resolveBaseUrl(config);
  const existingConfig = readExistingProviderConfig(config, settings);

  return {
    id: config.id,
    label: config.label,
    description: config.description,
    protocol: config.protocol,
    protocolOptions: config.protocolOptions ?? [],
    baseUrl: config.baseUrl,
    baseUrlPlaceholder:
      config.baseUrl === undefined ? defaultBaseUrl : undefined,
    defaultModelIds: getDefaultModelIds(config),
    models: config.models ?? [],
    modelsEditable: config.modelsEditable === true || !config.models,
    showAdvancedConfig: config.showAdvancedConfig === true,
    apiKeyPlaceholder: config.apiKeyPlaceholder,
    documentationUrl: resolveProviderDocumentationUrl(config, defaultBaseUrl),
    uiGroup: config.uiGroup ?? 'third-party',
    uiLabels: config.uiLabels,
    ...(existingConfig ? { existingConfig } : {}),
  };
}

function readProviderSetupInputs(
  config: ProviderConfig,
  params: Record<string, unknown>,
  resolveExistingApiKey?: (
    protocol: ProviderConfig['protocol'],
    baseUrl: string,
    modelIds: string[],
  ) => string | undefined,
): ProviderSetupInputs {
  const protocol = readOptionalString(params['protocol'], 'protocol') as
    | AuthType
    | undefined;
  if (
    protocol &&
    protocol !== config.protocol &&
    !config.protocolOptions?.includes(protocol)
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid protocol for provider "${config.id}"`,
    );
  }

  const wireApi = params['wireApi'] as ModelWireApi | undefined;
  let effectiveProtocol: AuthType;
  try {
    effectiveProtocol = resolveModelProtocol(protocol ?? config.protocol, {
      wireApi,
    })!;
  } catch (error) {
    throw RequestError.invalidParams(
      undefined,
      error instanceof Error ? error.message : String(error),
    );
  }

  let baseUrl = resolveBaseUrl(
    config,
    readOptionalString(params['baseUrl'], 'baseUrl'),
  ).trim();
  if (!baseUrl && config.baseUrl === undefined) {
    // Default to the EFFECTIVE route's endpoint: a Responses selection dials
    // the /v1-less default, so deriving from the raw bucket protocol would
    // persist the Chat Completions endpoint on the Responses wire.
    baseUrl = getDefaultBaseUrlForProtocol(effectiveProtocol);
  }
  if (!baseUrl) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing baseUrl for provider "${config.id}"`,
    );
  }

  const defaultModelIds = getDefaultModelIds(config);
  const modelIds = readStringArray(params['modelIds'], 'modelIds');
  const resolvedModelIds = modelIds.length > 0 ? modelIds : defaultModelIds;
  if (resolvedModelIds.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing modelIds for provider "${config.id}"`,
    );
  }

  // `apiKey` is optional on update: when the client omits it (e.g. it only
  // received `hasApiKey` from the list response), fall back to the stored key.
  const apiKey =
    readOptionalString(params['apiKey'], 'apiKey') ??
    resolveExistingApiKey?.(effectiveProtocol, baseUrl, resolvedModelIds);
  if (!apiKey) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing apiKey');
  }
  const apiKeyError = config.validateApiKey?.(apiKey, baseUrl);
  if (apiKeyError) {
    throw RequestError.invalidParams(undefined, apiKeyError);
  }

  const advancedConfig = readProviderAdvancedConfig(params['advancedConfig']);

  return {
    ...(protocol ? { protocol } : {}),
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    apiKey,
    modelIds: resolvedModelIds,
    ...(advancedConfig ? { advancedConfig } : {}),
  };
}

function readProviderConnectScope(value: unknown): SettingScope | undefined {
  if (value === undefined) return undefined;
  if (value === 'user') return SettingScope.User;
  if (value === 'workspace') return SettingScope.Workspace;
  throw RequestError.invalidParams(
    undefined,
    'Invalid scope for provider connect',
  );
}

function getNestedSettingValue(
  source: Record<string, unknown>,
  key: QwenCoreSettingKey,
): QwenSettingValue {
  let current: unknown = source;
  for (const segment of key.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (
    typeof current === 'string' ||
    typeof current === 'number' ||
    typeof current === 'boolean' ||
    Array.isArray(current)
  ) {
    return current as QwenSettingValue;
  }
  return undefined;
}

function readCoreSettingValues(
  source: Record<string, unknown>,
): Partial<Record<QwenCoreSettingKey, QwenSettingValue>> {
  const values: Partial<Record<QwenCoreSettingKey, QwenSettingValue>> = {};
  for (const key of QWEN_CORE_SETTING_KEYS) {
    const value = getNestedSettingValue(source, key);
    if (value !== undefined) {
      // Aux-model selectors persist as `authType:id\0baseUrl`; the suffix
      // can embed userinfo credentials and must not reach the ACP client.
      values[key] =
        typeof value === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(value)
          : value;
    }
  }
  return values;
}

/**
 * Folds a raw `tools.approvalMode` settings value into the mode
 * unrestricted live sessions must converge on. Parseable values are
 * normalized exactly the way boot accepts them (parseApprovalModeValue
 * trims, lowercases, and maps the legacy `auto_edit`/`autoedit` aliases), so
 * reload convergence agrees with the settings file for every boot-accepted
 * spelling. A MISSING or falsy key folds to AUTO — the same default
 * loadCliConfig derives in either case — so a key deletion reaches live
 * sessions on reload instead of pinning a stale privileged mode until daemon
 * restart.
 * A PRESENT but unparseable value returns undefined: boot rejects that file
 * outright (loadCliConfig has no catch around parseApprovalModeValue), so
 * folding it to AUTO would silently escalate the approval gate for every
 * live session; the reload loop keeps sessions on their current modes until
 * the file is corrected. Restricted (safe/bare) sessions ignore the file at
 * boot entirely; the reload loop converges them on DEFAULT separately.
 */
function foldReloadApprovalMode(raw: unknown): ApprovalMode | undefined {
  if (!raw) {
    return ApprovalMode.AUTO;
  }
  if (typeof raw === 'string') {
    try {
      return parseApprovalModeValue(raw);
    } catch {
      // Present but unparseable: boot would reject the file (see above).
    }
  }
  return undefined;
}

/**
 * True when a session's config derives from a restricted mode: safe/bare
 * sessions ignore `tools.approvalMode` at boot (loadCliConfig pins them to
 * DEFAULT), so reload must never converge them on a file-derived mode.
 */
function isRestrictedApprovalModeConfig(config: Config): boolean {
  return config.isSafeMode?.() === true || config.getBareMode?.() === true;
}

export function normalizeCoreSettingValue(
  key: QwenCoreSettingKey,
  value: unknown,
): QwenSettingValue {
  const definition = QWEN_CORE_SETTING_DEFINITIONS[key];
  switch (definition.type) {
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw RequestError.invalidParams(undefined, `${key} must be a boolean`);
      }
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw RequestError.invalidParams(undefined, `${key} must be a number`);
      }
      if (definition.min !== undefined && value < definition.min) {
        throw RequestError.invalidParams(
          undefined,
          `${key} must be at least ${definition.min}`,
        );
      }
      return value;
    case 'enum': {
      const values = definition.values as readonly string[] | undefined;
      if (typeof value !== 'string' || !values?.includes(value)) {
        throw RequestError.invalidParams(
          undefined,
          `${key} must be one of ${values?.join(', ')}`,
        );
      }
      return value;
    }
    case 'string': {
      if (value === undefined) return undefined;
      if (typeof value !== 'string') {
        throw RequestError.invalidParams(undefined, `${key} must be a string`);
      }
      // Strip control characters (incl. newlines) from string settings. Some
      // are embedded verbatim into instruction files / prompts — e.g.
      // general.outputLanguage is written into output-language.md, loaded as a
      // system instruction — where an embedded newline could forge a new
      // instruction line (persistent prompt injection).
      // eslint-disable-next-line no-control-regex
      const controlChars = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
      const sanitized = value.replace(controlChars, ' ').trim();
      // An input that is entirely control/whitespace chars (e.g. '\n') trims to
      // ''. For settings like model.name an empty string has different
      // semantics from undefined (a literal empty value vs. falling back to the
      // default), so collapse the empty result to undefined.
      return sanitized || undefined;
    }
    default:
      throw RequestError.invalidParams(
        undefined,
        `${key} has an unsupported setting type`,
      );
  }
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, 'Expected an array of strings');
  }
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

function normalizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = toRecord(value);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string' && key.trim()) {
      result[key.trim()] = item;
    }
  }
  return result;
}

function normalizeOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let numberValue: number;
  if (typeof value === 'number') {
    numberValue = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    numberValue = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  } else {
    numberValue = Number.NaN;
  }
  if (!Number.isInteger(numberValue) || numberValue <= 0) {
    throw RequestError.invalidParams(undefined, 'Expected a positive integer');
  }
  return numberValue;
}

function toMcpAppResourceLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeMcpServerConfig(value: unknown): QwenMcpServerConfig {
  const input = toRecord(value);
  const transport = input['transport'];
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
    throw RequestError.invalidParams(
      undefined,
      'MCP transport must be stdio, http, or sse',
    );
  }

  const server: QwenMcpServerConfig = { transport };
  const description = input['description'];
  if (typeof description === 'string' && description.trim()) {
    server.description = description.trim();
  }
  const cwd = input['cwd'];
  if (typeof cwd === 'string' && cwd.trim()) server.cwd = cwd.trim();
  const timeout = normalizeOptionalNumber(input['timeout']);
  if (timeout !== undefined) server.timeout = timeout;
  const versionNegotiation = toMcpVersionNegotiation(
    input['versionNegotiation'],
  );
  if (
    input['versionNegotiation'] !== undefined &&
    versionNegotiation === undefined
  ) {
    throw RequestError.invalidParams(
      undefined,
      'MCP versionNegotiation must be auto or legacy',
    );
  }
  server.versionNegotiation = versionNegotiation;
  server.appResourceMaxBytes = toMcpAppResourceLimit(
    input['appResourceMaxBytes'],
  );
  server.appResourceTimeoutMs = toMcpAppResourceLimit(
    input['appResourceTimeoutMs'],
  );
  if (typeof input['trust'] === 'boolean') server.trust = input['trust'];
  server.includeTools = normalizeStringArray(input['includeTools']);
  server.excludeTools = normalizeStringArray(input['excludeTools']);

  if (transport === 'stdio') {
    const command = input['command'];
    if (typeof command !== 'string' || !command.trim()) {
      throw RequestError.invalidParams(
        undefined,
        'Stdio MCP servers require a command',
      );
    }
    server.command = command.trim();
    server.args = normalizeStringArray(input['args']);
    server.env = normalizeStringRecord(input['env']);
    return server;
  }

  const urlKey = transport === 'http' ? 'httpUrl' : 'url';
  const url = input[urlKey];
  if (typeof url !== 'string' || !url.trim()) {
    throw RequestError.invalidParams(
      undefined,
      `${transport.toUpperCase()} MCP servers require a URL`,
    );
  }
  if (transport === 'http') server.httpUrl = url.trim();
  else server.url = url.trim();
  server.headers = normalizeStringRecord(input['headers']);
  return server;
}

function toStoredMcpServerConfig(
  server: QwenMcpServerConfig,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of [
    'timeout',
    'versionNegotiation',
    'appResourceMaxBytes',
    'appResourceTimeoutMs',
    'trust',
    'description',
    'includeTools',
    'excludeTools',
  ] as const) {
    if (server[key] !== undefined) result[key] = server[key];
  }
  if (server.transport === 'stdio') {
    result['command'] = server.command;
    if (server.args !== undefined) result['args'] = server.args;
    if (server.cwd !== undefined) result['cwd'] = server.cwd;
    if (server.env !== undefined) result['env'] = server.env;
  } else if (server.transport === 'http') {
    result['httpUrl'] = server.httpUrl;
    if (server.headers !== undefined) result['headers'] = server.headers;
  } else {
    result['url'] = server.url;
    if (server.headers !== undefined) result['headers'] = server.headers;
  }
  return result;
}

function toMcpServerConfig(value: unknown): QwenMcpServerConfig | undefined {
  const server = toRecord(value);
  if (typeof server['httpUrl'] === 'string') {
    return {
      transport: 'http',
      httpUrl: server['httpUrl'],
      headers: normalizeStringRecord(server['headers']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  if (typeof server['url'] === 'string') {
    return {
      transport: 'sse',
      url: server['url'],
      headers: normalizeStringRecord(server['headers']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  if (typeof server['command'] === 'string') {
    return {
      transport: 'stdio',
      command: server['command'],
      args: normalizeStringArray(server['args']),
      cwd: typeof server['cwd'] === 'string' ? server['cwd'] : undefined,
      env: normalizeStringRecord(server['env']),
      timeout: normalizeOptionalNumber(server['timeout']),
      versionNegotiation: toMcpVersionNegotiation(server['versionNegotiation']),
      appResourceMaxBytes: toMcpAppResourceLimit(server['appResourceMaxBytes']),
      appResourceTimeoutMs: toMcpAppResourceLimit(
        server['appResourceTimeoutMs'],
      ),
      trust: typeof server['trust'] === 'boolean' ? server['trust'] : undefined,
      description:
        typeof server['description'] === 'string'
          ? server['description']
          : undefined,
      includeTools: normalizeStringArray(server['includeTools']),
      excludeTools: normalizeStringArray(server['excludeTools']),
      extensionName:
        typeof server['extensionName'] === 'string'
          ? server['extensionName']
          : undefined,
    };
  }
  return undefined;
}

function toMcpVersionNegotiation(
  value: unknown,
): 'auto' | 'legacy' | undefined {
  return value === 'auto' || value === 'legacy' ? value : undefined;
}

function redactSecretRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return record
    ? Object.fromEntries(
        Object.keys(record).map((key) => [key, REDACTED_MCP_SECRET]),
      )
    : record;
}

function restoreSecretRecord(
  incoming: Record<string, string> | undefined,
  prior: unknown,
): Record<string, string> | undefined {
  if (!incoming) return incoming;
  const priorRecord = toRecord(prior);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== REDACTED_MCP_SECRET) {
      result[key] = value;
      continue;
    }
    const priorValue = priorRecord[key];
    if (typeof priorValue === 'string') result[key] = priorValue;
  }
  return result;
}

// Hooks carry the same secret classes as MCP servers — command-hook `env`
// (tokens passed to scripts) and http-hook `headers` (auth). Mask them in the
// settings response and restore them on write, mirroring the MCP scheme.
function redactHookSecrets(hook: QwenHookDefinition): QwenHookDefinition {
  return {
    ...hook,
    hooks: hook.hooks.map((config) => ({
      ...config,
      ...(config.env ? { env: redactSecretRecord(config.env) } : {}),
      ...(config.headers
        ? { headers: redactSecretRecord(config.headers) }
        : {}),
    })),
  };
}

function restoreRedactedHookSecrets(
  hook: QwenHookDefinition,
  prior: Record<string, unknown>,
): QwenHookDefinition {
  const priorHooks = Array.isArray(prior['hooks'])
    ? (prior['hooks'] as unknown[])
    : [];
  return {
    ...hook,
    hooks: hook.hooks.map((config, i) => {
      const priorConfig = toRecord(priorHooks[i]);
      return {
        ...config,
        ...(config.env
          ? { env: restoreSecretRecord(config.env, priorConfig['env']) }
          : {}),
        ...(config.headers
          ? {
              headers: restoreSecretRecord(
                config.headers,
                priorConfig['headers'],
              ),
            }
          : {}),
      };
    }),
  };
}

function readMcpServers(
  source: Record<string, unknown>,
  scope: QwenSettingsScope | 'extension',
): Array<{
  name: string;
  scope: QwenSettingsScope | 'extension';
  server: QwenMcpServerConfig;
}> {
  const servers = toRecord(source['mcpServers']);
  return Object.entries(servers)
    .map(([name, value]) => {
      try {
        const server = toMcpServerConfig(value);
        // Never expose stdio env or http/sse auth headers in plaintext in the
        // settings response — they routinely hold API keys / tokens.
        return server
          ? { name, scope, server: redactMcpServerSecrets(server) }
          : undefined;
      } catch (error) {
        debugLogger.warn(
          `Skipping malformed MCP server config [${scope}:${name}]:`,
          error,
        );
        return undefined;
      }
    })
    .filter(
      (
        entry,
      ): entry is {
        name: string;
        scope: QwenSettingsScope | 'extension';
        server: QwenMcpServerConfig;
      } => !!entry,
    );
}

function isHookEvent(value: unknown): value is QwenHookEvent {
  return (
    typeof value === 'string' &&
    QWEN_HOOK_EVENTS.includes(value as QwenHookEvent)
  );
}

function normalizeHookConfig(
  value: unknown,
  configured?: Record<string, unknown>,
): QwenHookConfig {
  const input = toRecord(value);
  const type = input['type'];
  if (type !== 'command' && type !== 'http') {
    throw RequestError.invalidParams(
      undefined,
      'Hook type must be command or http',
    );
  }
  const config: QwenHookConfig = { type };
  applyRequiresCheckout(config, input, type, configured);
  if (type === 'command') {
    const command = input['command'];
    const args = input['args'];
    if (!isNonBlankHookCommand(command)) {
      throw RequestError.invalidParams(
        undefined,
        'Command hooks require a command',
      );
    }
    if (args === undefined) {
      config.command = command.trim();
    } else {
      const configuredCommand = configured?.['command'];
      config.command =
        typeof configuredCommand === 'string' ? configuredCommand : command;
      if (!isCommandHookArgs(args)) {
        const reason = 'Command hook args must be a list of strings';
        if (configured === undefined) {
          throw RequestError.invalidParams(undefined, reason);
        }
        // Keep the handler visible and prevent an unchanged echo from
        // turning it into a shell hook.
        config.args = null;
        config.invalidReason = reason;
      } else {
        const configuredArgs = configured
          ? (configured['args'] ?? input['argsForDisplay'])
          : undefined;
        config.args = [
          ...(isCommandHookArgs(configuredArgs) ? configuredArgs : args),
        ];
      }
    }
    config.env = normalizeStringRecord(input['env']);
    if (typeof input['async'] === 'boolean') config.async = input['async'];
    const shell = input['shell'];
    if (shell === 'bash' || shell === 'powershell') config.shell = shell;
  } else {
    const url = input['url'];
    if (typeof url !== 'string' || !url.trim()) {
      throw RequestError.invalidParams(undefined, 'HTTP hooks require a URL');
    }
    config.url = url.trim();
    config.headers = normalizeStringRecord(input['headers']);
    config.allowedEnvVars = normalizeStringArray(input['allowedEnvVars']);
    if (typeof input['once'] === 'boolean') config.once = input['once'];
  }
  if (typeof input['if'] === 'string' && input['if']) config.if = input['if'];
  const onFailure = input['onFailure'];
  if (onFailure === 'continue' || onFailure === 'block') {
    config.onFailure = onFailure;
  }
  const timeout = normalizeOptionalNumber(input['timeout']);
  if (timeout !== undefined) config.timeout = timeout;
  for (const key of ['name', 'description', 'statusMessage'] as const) {
    const item = input[key];
    if (typeof item === 'string' && item.trim()) {
      config[key] = item.trim();
    }
  }
  return config;
}

function normalizeHookDefinition(
  value: unknown,
  configuredValue?: unknown,
): QwenHookDefinition {
  const input = toRecord(value);
  const hooks = input['hooks'];
  if (!Array.isArray(hooks) || hooks.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      'Hook definition requires at least one hook',
    );
  }
  const configuredHooks = toRecord(configuredValue)['hooks'];
  const definition: QwenHookDefinition = {
    hooks: hooks.map((hook, index) =>
      normalizeHookConfig(
        hook,
        configuredValue === undefined
          ? undefined
          : toRecord(
              Array.isArray(configuredHooks)
                ? configuredHooks[index]
                : undefined,
            ),
      ),
    ),
  };
  if (typeof input['matcher'] === 'string') {
    definition.matcher = input['matcher'];
  }
  if (typeof input['sequential'] === 'boolean') {
    definition.sequential = input['sequential'];
  }
  return definition;
}

function readHooks(
  source: Record<string, unknown>,
  scope: QwenSettingsScope | 'extension',
  extensionName?: string,
  configuredHooks?: unknown,
): Array<{
  event: QwenHookEvent;
  scope: QwenSettingsScope | 'extension';
  index: number;
  hook: QwenHookDefinition;
  extensionName?: string;
}> {
  const hooksRoot = toRecord(source['hooks']);
  const configuredRoot = toRecord(configuredHooks);
  const entries: Array<{
    event: QwenHookEvent;
    scope: QwenSettingsScope | 'extension';
    index: number;
    hook: QwenHookDefinition;
    extensionName?: string;
  }> = [];
  for (const event of QWEN_HOOK_EVENTS) {
    const eventHooks = hooksRoot[event];
    const configuredEventHooks = configuredRoot[event];
    if (!Array.isArray(eventHooks)) continue;
    eventHooks.forEach((hookValue, index) => {
      try {
        entries.push({
          event,
          scope,
          index,
          hook: redactHookSecrets(
            normalizeHookDefinition(
              hookValue,
              (Array.isArray(configuredEventHooks)
                ? configuredEventHooks[index]
                : undefined) ?? null,
            ),
          ),
          extensionName,
        });
      } catch (error) {
        debugLogger.warn(
          `Skipping malformed hook entry [${scope}:${event}:${index}]:`,
          error,
        );
      }
    });
  }
  return entries;
}

function toSettingsScope(scope: unknown): SettingScope {
  if (scope === 'workspace') return SettingScope.Workspace;
  if (scope === 'user') return SettingScope.User;
  throw RequestError.invalidParams(
    undefined,
    'scope must be user or workspace',
  );
}

function readScopeSettings(
  settings: LoadedSettings,
  scope: QwenSettingsScope,
): Record<string, unknown> {
  return settings.forScope(toSettingsScope(scope)).settings as Record<
    string,
    unknown
  >;
}

async function resolvePreferredMemoryFile(
  dir: string,
  fallbackFilename: string,
): Promise<string> {
  for (const filename of getAllMemoryFilenames()) {
    const filePath = path.join(dir, filename);
    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      // Try the next configured file name.
    }
  }

  return path.join(dir, fallbackFilename);
}

async function resolveQwenMemoryPaths(params: {
  cwd: string;
  autoMemoryDir: string;
}): Promise<QwenMemoryPaths> {
  const fallbackFilename = getAllMemoryFilenames()[0] ?? 'QWEN.md';
  const userMemoryFile = await resolvePreferredMemoryFile(
    Storage.getGlobalQwenDir(),
    fallbackFilename,
  );
  const projectMemoryFile = await resolvePreferredMemoryFile(
    params.cwd,
    fallbackFilename,
  );
  // Resolve-only: `getMemoryPaths` is a read query, so it must not create
  // files or directories as a side effect (the old code ran ensureMemoryFile
  // + fs.mkdir on every call, including against a client-controlled
  // projectRoot). Callers that write memory are responsible for ensuring the
  // target exists.
  return {
    userMemoryFile,
    projectMemoryFile,
    autoMemoryDir: params.autoMemoryDir,
  };
}

/**
 * Reverse tool channel (issue #5626, Phase 2). Deliver one JSON-RPC MCP frame
 * for a client-hosted (extension) MCP server UP to the parent serve process
 * over the `qwen/control/client_mcp/message` ext-method, returning the
 * client-hosted server's correlated reply. Shared by the bootstrap
 * (workspace-level) sender in `runAcpAgent` and the per-session sender
 * (`buildClientMcpSender`).
 *
 * The parent's `BridgeClient.extMethod` wraps the reply in `{ payload }`
 * (notifications resolve with a synthetic ack in the same envelope). A missing
 * `connection` (frame arrived before the ACP connection was wired) or a missing
 * `payload` (contract break / older parent) surfaces as a transport error so
 * the agent's MCP client fails fast instead of hanging.
 */
// Exported for unit tests (error branches); not part of the public agent API.
export async function deliverClientMcpMessage(
  connection: AgentSideConnection | undefined,
  serverName: string,
  message: JSONRPCMessage,
  sessionId?: string,
): Promise<JSONRPCMessage> {
  if (!connection) {
    throw new Error(
      `client MCP server '${serverName}' has no ACP connection yet`,
    );
  }
  const { payload } = await requestDaemon(
    connection,
    SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
    {
      server: serverName,
      payload: message,
      ...(sessionId ? { sessionId } : {}),
    },
  );
  if (payload === undefined || payload === null) {
    throw new Error(
      `client_mcp/message returned no payload for server '${serverName}'`,
    );
  }
  return payload as JSONRPCMessage;
}

/**
 * Build the ACP child's side of the managed guard. It carries no provider
 * endpoint or credential; those remain in the daemon. The private parent
 * validates the session and active prompt before calling its provider.
 */
export function createManagedExternalToolGuard(
  connection: AgentSideConnection,
  options: { externalProviderAttached: boolean } = {
    externalProviderAttached: false,
  },
): ToolInvocationGuard {
  return async (context) => {
    // With only the daemon's built-in policy attached there is no external
    // provider to consult: every non-shell tool is structurally allowed,
    // so resolve locally instead of paying a serialized child-daemon-child
    // round trip on every tool call. The shell-executing tools still go to
    // the daemon because they are the only ones the built-in policy inspects.
    if (
      !options.externalProviderAttached &&
      !SHELL_EXECUTING_TOOL_NAMES.has(context.toolName)
    ) {
      return { allowed: true };
    }
    const invocation = context.invocationContext;
    if (!invocation && options.externalProviderAttached) {
      throw new Error(
        'Managed external tool guard requires a runtime invocation context.',
      );
    }
    // Subagent reasoning loops, cron turns, background notifications, and
    // resumed background agents run without an invocation context by design.
    // Under the built-in policy alone the daemon only needs the session
    // identity, so fall back to the scheduler-owned session id and skip the
    // prompt binding instead of denying every shell call those paths make.
    const sessionId = invocation?.sessionId ?? context.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error(
        'Managed external tool guard requires a session identity.',
      );
    }
    if (context.signal.aborted) {
      throw new DOMException('Tool invocation aborted', 'AbortError');
    }
    let rejectOnAbort: ((error: Error) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    const onAbort = () =>
      rejectOnAbort?.(
        new DOMException('Tool invocation aborted', 'AbortError'),
      );
    context.signal.addEventListener('abort', onAbort, { once: true });
    // Close the check-to-listener race: AbortSignal does not replay an abort
    // event to a listener added after the signal has already transitioned.
    if (context.signal.aborted) onAbort();
    try {
      const response = await Promise.race([
        requestDaemon(
          connection,
          SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
          {
            sessionId,
            ...(invocation ? { promptId: invocation.promptId } : {}),
            toolCallId: context.callId,
            toolName: context.toolName,
            arguments: context.args,
            ...(context.permissionChecked === true
              ? { permissionChecked: true }
              : {}),
            // A sub-agent pinned to a worktree executes here, not in the
            // session's own directory; the host validates this before use.
            ...(typeof context.cwd === 'string' && context.cwd.length > 0
              ? { invocationCwd: context.cwd }
              : {}),
          },
        ),
        aborted,
      ]);
      const keys = Object.keys(response);
      if (
        typeof response['allowed'] !== 'boolean' ||
        keys.some((key) => key !== 'allowed' && key !== 'reason')
      ) {
        throw new Error(
          'Managed external tool guard returned an invalid reply.',
        );
      }
      if (response['allowed']) {
        if (Object.hasOwn(response, 'reason')) {
          throw new Error(
            'Managed external tool guard allow reply contains a reason.',
          );
        }
        return { allowed: true };
      }
      const reason = response['reason'];
      if (reason === undefined) return { allowed: false };
      if (!isValidExternalToolGuardDenialReason(reason)) {
        throw new Error(
          'Managed external tool guard denial reason is invalid.',
        );
      }
      return { allowed: false, reason };
    } finally {
      context.signal.removeEventListener('abort', onAbort);
    }
  };
}

interface RuntimeMcpRequest {
  name: string;
  runtimeClientId: string;
}

interface RuntimeMcpAddRequest extends RuntimeMcpRequest {
  config: MCPServerConfig;
}

function readRuntimeMcpRequest(
  params: Record<string, unknown>,
): RuntimeMcpRequest {
  const name = params['name'];
  if (typeof name !== 'string' || name.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing name');
  }
  if (!isValidServerName(name)) {
    throw RequestError.invalidParams(
      undefined,
      'Server name must be ≤256 chars, alphanumeric + underscore/hyphen, and not a reserved JS property name',
    );
  }
  const originatorClientId = params['originatorClientId'];
  return {
    name,
    runtimeClientId:
      typeof originatorClientId === 'string' && originatorClientId.length > 0
        ? originatorClientId
        : 'daemon',
  };
}

function readRuntimeMcpAddRequest(
  params: Record<string, unknown>,
): RuntimeMcpAddRequest {
  const request = readRuntimeMcpRequest(params);
  const config = params['config'];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing config');
  }
  // Runtime callers cannot grant trust, inject credentials, change tool
  // filters, claim a loader-assigned scope, or choose a process working
  // directory.
  const {
    trust: _trust,
    authProviderType: _auth,
    includeTools: _inc,
    excludeTools: _exc,
    cwd: _cwd,
    env: _env,
    oauth: _oauth,
    headers: _headers,
    type: _type,
    scope: _scope,
    [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: clientMcpOverWs,
    ...safeConfig
  } = config as ClientMcpOverWsRuntimeConfig;
  if (clientMcpOverWs === true) {
    (safeConfig as Record<string, unknown>)['type'] = 'sdk';
  }
  return {
    ...request,
    config: safeConfig as MCPServerConfig,
  };
}

function getRuntimeMcpManager(config: Config): McpClientManager {
  const manager = config.getToolRegistry()?.getMcpClientManager();
  if (!manager) {
    throw RequestError.internalError(
      undefined,
      'McpClientManager unavailable on this Config',
    );
  }
  return manager;
}

async function addRuntimeMcpServer(
  manager: McpClientManager,
  request: RuntimeMcpAddRequest,
  options?: { firstParty?: boolean },
): Promise<RuntimeMcpServerAddResult> {
  try {
    return await manager.addRuntimeMcpServer(
      request.name,
      request.config,
      request.runtimeClientId,
      options,
    );
  } catch (err) {
    if (err instanceof McpBudgetWouldExceedError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
      });
    }
    if (err instanceof McpServerSpawnFailedError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
        ...err.details,
      });
    }
    if (err instanceof InvalidMcpConfigError) {
      throw new RequestError(-32099, err.message, {
        errorKind: err.code,
        serverName: err.serverName,
        reason: err.reason,
      });
    }
    throw err;
  }
}

export async function runAcpAgent(
  config: Config,
  settings: LoadedSettings,
  argv: CliArgs,
  options?: {
    privateParentCapability?: string;
    conversationsRuntimeProvenance?: boolean;
    /** Accepted by the CLI entry point only from a private ACP parent. */
    executionEngine?: 'managed';
    /** Where a Managed host's sessions execute their tools. */
    managedRuntimeEnvironment?: ConfigParameters['managedRuntimeEnvironment'];
    externalToolGuardRequired?: boolean;
    externalToolGuardProviderAttached?: boolean;
  } & AcpStandbyBootstrapOptions,
) {
  // Conversations-runtime provenance, accepted by the CLI entry point only in
  // ACP mode with the private parent capability present. Frozen for the
  // process lifetime alongside the writer-lease snapshot.
  const conversationsRuntimeProvenance =
    options?.conversationsRuntimeProvenance === true;
  const hostExecutionEngine: SessionExecutionEngine =
    options?.executionEngine ?? 'legacy';
  sandboxGuards.assertSandboxAcpHostAllowed(
    config,
    hostExecutionEngine,
    options?.externalToolGuardRequired === true,
  );
  // Freeze the restart-required writer protocol before the first await.
  // Per-request settings reloads must not mix leased and legacy writers
  // within one ACP process lifetime. A Managed Session log requires the lease.
  const sessionWriterLeaseEnabledAtStartup =
    conversationsRuntimeProvenance ||
    hostExecutionEngine === 'managed' ||
    (typeof config.isSessionWriterLeaseEnabled === 'function'
      ? config.isSessionWriterLeaseEnabled()
      : settings.merged.experimental?.sessionWriterLease === true);
  const privateParentCapability =
    options === undefined
      ? process.env[PRIVATE_ACP_CAPABILITY_ENV]
      : options.privateParentCapability;
  delete process.env[PRIVATE_ACP_CAPABILITY_ENV];
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_ENV];
  delete process.env[PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV];
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  const externalToolGuardRequired = options?.externalToolGuardRequired === true;
  const externalToolGuardProviderAttached =
    options?.externalToolGuardProviderAttached === true;
  if (externalToolGuardRequired && privateParentCapability === undefined) {
    throw new Error(
      'Required external tool guard is available only to a private managed ACP parent.',
    );
  }
  if (
    hostExecutionEngine === 'managed' &&
    privateParentCapability === undefined
  ) {
    throw new Error(
      'A Managed ACP host is available only to a private managed ACP parent.',
    );
  }

  // Reverse tool channel (issue #5626, Phase 2). Runtime-MCP-add targets the
  // BOOTSTRAP (workspace-level) config's `McpClientManager` — `this.config` in
  // the `workspaceMcpRuntimeAdd` handler — so a client-hosted MCP server's SDK
  // callback must be bound HERE, not only on per-session configs. The ACP
  // `connection` doesn't exist until `new AgentSideConnection` runs below, so
  // the sender is late-bound: it reads the connection lazily when the agent
  // first drives the client-hosted server. Filled synchronously by the
  // `AgentSideConnection` callback before any MCP frame can flow.
  let acpConnection: AgentSideConnection | undefined;
  const bootstrapClientMcpSender: SendSdkMcpMessage = (serverName, message) =>
    deliverClientMcpMessage(acpConnection, serverName, message);

  const standbyCache = prepareStandbyCache(config, settings, options);
  beginAcpBootstrapConfigProfiling();
  try {
    await config.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      // Bootstrap skips MCP discovery — each session runs its own
      // pool-routed discovery, so bootstrap-level spawns would be
      // redundant subprocess leaks (W119).
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
      workspaceSessionCache: standbyCache,
      ...(options?.standbyOnlyLightweightBootstrap
        ? {
            skipSkillManager: true,
            lenientToolWarmup: true,
            lightweightBootstrap: true,
          }
        : {}),
      // Bind the workspace-level manager's SDK callback so a runtime-added
      // client-hosted MCP server (#5626) round-trips over the parent WS.
      sendSdkMcpMessage: bootstrapClientMcpSender,
    });
  } finally {
    endAcpBootstrapConfigProfiling();
  }
  // Surface initialize-time config warnings to stderr (stdout carries ACP frames).
  const bootstrapEmittedWarnings = emitAcpConfigWarnings(config);
  configureSessionTranscriptIndexCacheLimits({
    maxBytes: ACP_CHILD_INDEX_CACHE_MAX_BYTES,
    oversizedMaxBytes: ACP_CHILD_INDEX_CACHE_OVERSIZED_MAX_BYTES,
  });
  const eventLoopMonitor = startEventLoopLagMonitor({
    suspendThresholdMs: ACP_EVENT_LOOP_STALL_RESTART_MS,
    onNewMaxStall: (maxMs) => {
      console.error(`[perf] acp agent event loop stall: max=${maxMs}ms`);
    },
  });

  let agentInstance: QwenAgent | undefined;
  let connection: AgentSideConnection;
  let output: ReturnType<typeof createAcpOutput>;
  const hooksSettingsWatcher = createAcpHooksSettingsWatcherLifecycle({
    config,
    settings,
    getAgent: () => agentInstance,
    options,
    debugLogger,
  });
  markAcpStartup('transportSetupStart');
  try {
    output = createAcpOutput(process.stdout);
    const stdin = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;

    // Stdout is used to send messages to the client, so console.log/console.info
    // messages to stderr so that they don't interfere with ACP.
    console.log = console.error;
    console.info = console.error;
    console.debug = console.error;

    let initializeRequestId: string | number | null | undefined;
    const pendingNewSessionRequestIds = new Set<string | number | null>();
    const stream = ndJsonStream(output.stream, stdin, {
      onMessageObserved: ({ direction, bytes, message }) => {
        if (direction === 'sent') {
          observeAcpToolResultWire(message, bytes);
        }
        if (
          direction === 'received' &&
          'id' in message &&
          'method' in message
        ) {
          if (message.method === 'session/new') {
            pendingNewSessionRequestIds.add(message.id);
          } else if (message.method === 'initialize') {
            initializeRequestId = message.id;
          }
          return;
        }
        if (
          direction === 'sent' &&
          'id' in message &&
          !('method' in message) &&
          pendingNewSessionRequestIds.delete(message.id) &&
          'result' in message &&
          typeof message.result === 'object' &&
          message.result !== null &&
          'sessionId' in message.result &&
          typeof message.result.sessionId === 'string'
        ) {
          const sessionId = message.result.sessionId;
          setImmediate(() => {
            const session = agentInstance
              ?.getActiveSessions()
              .find((candidate) => candidate.getId() === sessionId);
            const generator = session
              ?.getConfig()
              .getContentGenerator({ allowUninitialized: true });
            if (!generator) return;
            void preloadContentGenerator(generator).catch((error: unknown) => {
              debugLogger.debug(
                `[ACP] Session provider preload failed for ${sessionId}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
          }).unref();
        }
        if (
          direction !== 'sent' ||
          initializeRequestId === undefined ||
          !('id' in message) ||
          'method' in message ||
          message.id !== initializeRequestId
        ) {
          return;
        }
        initializeRequestId = undefined;
        if ('result' in message) {
          void initializeTelemetry(config).then(() => {
            registerAcpEventLoopLagGauge(() => eventLoopMonitor.snapshot());
          });
        }
      },
    });
    connection = new AgentSideConnection((conn) => {
      acpConnection = conn;
      const managedToolInvocationGuard = externalToolGuardRequired
        ? createManagedExternalToolGuard(conn, {
            externalProviderAttached: externalToolGuardProviderAttached,
          })
        : undefined;
      agentInstance = new QwenAgent(
        config,
        settings,
        argv,
        conn,
        privateParentCapability,
        sessionWriterLeaseEnabledAtStartup,
        managedToolInvocationGuard,
        externalToolGuardProviderAttached,
        conversationsRuntimeProvenance,
        hostExecutionEngine,
        options?.managedRuntimeEnvironment,
        bootstrapEmittedWarnings,
        options?.standbyOnlyLightweightBootstrap === true,
        standbyCache,
        hooksSettingsWatcher,
      );
      return agentInstance;
    }, stream);
    markAcpStartup('transportSetupEnd');
    // Read at call time rather than captured: the connection sets
    // `agentInstance` when it builds the agent, and this runs first. The
    // inbox is bound by the first hosted session, but it has to be closed
    // on every path out — including a bare signal, which reaches neither
    // `disposeSessions` nor `finishManagedShutdown`.
    registerCleanup(() => agentInstance?.closePeerMessaging());
  } catch (err) {
    eventLoopMonitor.dispose();
    throw err;
  }

  hooksSettingsWatcher.startImmediateIfEnabled();
  registerCleanup(() => hooksSettingsWatcher.stop());

  // Both the SIGTERM handler and the IDE-initiated close path need
  // to drain the MCP pool before runExitCleanup. Single helper
  // closure keeps the timeout + log labels consistent.
  let drainPoolPromise: Promise<void> | undefined;
  const drainPoolBeforeExit = async (
    label: string,
    strict = false,
  ): Promise<void> => {
    if (!agentInstance) return;
    try {
      drainPoolPromise ??= agentInstance.shutdownMcpPool(8_000);
      await drainPoolPromise;
    } catch (err) {
      debugLogger.error(`[ACP] MCP pool drain (${label}) error:`, err);
      if (strict) throw err;
    }
  };

  let disposeSessionsPromise: Promise<void> | undefined;
  const disposeSessionsOnce = (): Promise<void> => {
    if (!agentInstance) return Promise.resolve();
    disposeSessionsPromise ??= agentInstance.disposeSessions();
    return disposeSessionsPromise;
  };

  // Handle SIGTERM/SIGINT for graceful shutdown.
  // Without this, signal handlers registered elsewhere in the CLI
  // (e.g., stdin raw mode restoration) override the default exit behavior,
  // causing the ACP process to ignore termination signals.
  let shuttingDown = false;
  let managedShutdownPromise: Promise<void> | undefined;
  let sessionEndPromise: Promise<void> | undefined;

  // Helper to fire SessionEnd hook once, preventing double-fire from both
  // shutdown handler path and connection.closed path.
  const fireSessionEndOnce = (
    reason: SessionEndReason,
    managedConfigs?: Config[],
  ): Promise<void> => {
    if (sessionEndPromise) return sessionEndPromise;

    sessionEndPromise = (async () => {
      const configs = new Set<Config>(managedConfigs ?? [config]);
      if (!managedConfigs) {
        const sessions = agentInstance?.getActiveSessions();
        if (sessions) {
          for (const session of sessions) {
            const sessionConfig = session.getConfig?.();
            if (sessionConfig) {
              configs.add(sessionConfig);
            }
          }
        }
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      timeout.unref();
      try {
        const results = await Promise.allSettled(
          [...configs].flatMap((cfg) => {
            const hookSystem = cfg.getHookSystem?.();
            if (
              cfg.getDisableAllHooks?.() ||
              !hookSystem ||
              typeof hookSystem.fireSessionEndEvent !== 'function' ||
              !cfg.hasHooksForEvent?.('SessionEnd')
            ) {
              return [];
            }
            const sessionId = cfg.getSessionId?.();
            return [
              Promise.resolve().then(() =>
                sessionId
                  ? sessionIdContext.run(sessionId, () =>
                      hookSystem.fireSessionEndEvent(reason, controller.signal),
                    )
                  : hookSystem.fireSessionEndEvent(reason, controller.signal),
              ),
            ];
          }),
        );
        const failures = results
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason);
        // A SessionEnd hook that outlives the 30s budget is cancelled rather
        // than rejected: `fireSessionEndEvent` resolves to `undefined` for a
        // cancelled hook (the `{ success: false, outcome: 'cancelled' }`
        // result never rejects), so `Promise.allSettled` cannot observe it and
        // `failures` above stays empty. Detect the abort directly so the
        // cancellation is recorded at all, instead of the CLI exiting 0 as
        // though every hook had run. What recording it buys depends on the
        // caller: the throw below is gated on `managedConfigs`, so a managed
        // shutdown turns it into a non-zero exit while an unmanaged one gets
        // the warning line only.
        if (controller.signal.aborted) {
          failures.push(
            new Error(
              'SessionEnd hook did not complete within 30s (cancelled)',
            ),
          );
        }
        for (const failure of failures) {
          debugLogger.warn(
            `SessionEnd hook failed: ${failure instanceof Error ? failure.message : String(failure)}`,
          );
        }
        if (managedConfigs && failures.length > 0) {
          throw new AggregateError(failures, 'SessionEnd hook shutdown failed');
        }
      } finally {
        clearTimeout(timeout);
      }
    })();
    return sessionEndPromise;
  };

  const shutdownManagedAgent = (
    reason: SessionEndReason,
    label: string,
  ): Promise<void> => {
    if (managedShutdownPromise) return managedShutdownPromise;
    const agent = agentInstance;
    if (!agent?.isTrustedManagedParent()) {
      return Promise.reject(
        new Error('Managed shutdown requires a trusted private parent'),
      );
    }
    const terminal = agent.beginManagedShutdown();
    hooksSettingsWatcher.stop();
    managedShutdownPromise = (async () => {
      const failures: unknown[] = [];
      try {
        await terminal.writerShutdown;
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Managed writer shutdown error:', error);
        const retainedLockPaths = terminal.configs.flatMap((config) => {
          if (
            typeof config.getSessionRuntimeBaseDir !== 'function' ||
            typeof config.getSessionId !== 'function'
          ) {
            return [];
          }
          return [
            path.join(
              config.getSessionRuntimeBaseDir(),
              'tmp',
              'session-writer-locks',
              `${encodeURIComponent(config.getSessionId())}.lock`,
            ),
          ];
        });
        writeStderrLineSafe(
          'qwen --acp: managed session writer shutdown failed; a writer lock may be retained for safety. ' +
            'Verify that no previous writer is running before manual cleanup.' +
            (retainedLockPaths.length > 0
              ? ` Candidate lock paths: ${retainedLockPaths.join(', ')}`
              : ''),
        );
      }
      try {
        await fireSessionEndOnce(reason, terminal.configs);
      } catch (error) {
        failures.push(error);
      }
      try {
        await agent.finishManagedShutdown(terminal.configs);
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Managed resource shutdown error:', error);
      }
      try {
        await drainPoolBeforeExit(label, true);
      } catch (error) {
        failures.push(error);
      }
      try {
        await runExitCleanup();
      } catch (error) {
        failures.push(error);
        debugLogger.error('[ACP] Cleanup error:', error);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Managed ACP shutdown failed');
      }
    })();
    return managedShutdownPromise;
  };

  const shutdownHandler = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    hooksSettingsWatcher.markClosing();
    prepareFileWatchersForProcessExit();
    debugLogger.debug('[ACP] Shutdown signal received, closing streams');

    if (agentInstance?.isTrustedManagedParent()) {
      let exitCode = 0;
      try {
        await shutdownManagedAgent(SessionEndReason.Other, 'signal');
      } catch (err) {
        exitCode = 1;
        debugLogger.error('[ACP] Managed shutdown error:', err);
      } finally {
        hooksSettingsWatcher.stop();
        eventLoopMonitor.dispose();
      }
      try {
        process.stdin.destroy();
        process.stdout.destroy();
      } catch {
        // streams may already be closed
      }
      process.exit(exitCode);
      return;
    }

    try {
      // Fire SessionEnd hook for all active sessions (aligned with core path)
      await fireSessionEndOnce(SessionEndReason.Other);
      await disposeSessionsOnce();

      try {
        process.stdin.destroy();
      } catch {
        // stdin may already be closed
      }
      try {
        process.stdout.destroy();
      } catch {
        // stdout may already be closed
      }
      // Drain the workspace MCP pool BEFORE runExitCleanup so the
      // descendant pid sweep can SIGTERM wrapper grandchildren.
      await drainPoolBeforeExit('signal');
    } catch (err) {
      debugLogger.error('[ACP] Shutdown error:', err);
    } finally {
      eventLoopMonitor.dispose();
    }
    // Clean up child processes (MCP servers, etc.) and force exit.
    // Without this, orphan subprocesses keep the Node.js event loop alive
    // and the CLI process never terminates after the IDE disconnects.
    runExitCleanup()
      .catch((err) => {
        debugLogger.error('[ACP] Cleanup error:', err);
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on('SIGTERM', shutdownHandler);
  process.on('SIGINT', shutdownHandler);

  const shutdownFailures: unknown[] = [];
  try {
    await connection.closed;
    hooksSettingsWatcher.markClosing();
    prepareFileWatchersForProcessExit();
    if (agentInstance?.isTrustedManagedParent()) {
      try {
        await shutdownManagedAgent(
          SessionEndReason.PromptInputExit,
          'ide_close',
        );
      } catch (error) {
        process.exitCode = 1;
        throw error;
      }
    } else {
      // Connection closed by IDE - fire SessionEnd hook (aligned with core path)
      await fireSessionEndOnce(SessionEndReason.PromptInputExit);
      // Mirror the SIGTERM handler's pool drain on the IDE-initiated
      // normal close path to avoid leaking shared MCP entries.
      await drainPoolBeforeExit('ide_close');
      await disposeSessionsOnce();
    }
  } catch (error) {
    shutdownFailures.push(error);
  } finally {
    hooksSettingsWatcher.markClosing();
    try {
      if (!shuttingDown) await output.close();
    } catch (error) {
      if (!shuttingDown) shutdownFailures.push(error);
    }
    process.off('SIGTERM', shutdownHandler);
    process.off('SIGINT', shutdownHandler);
    hooksSettingsWatcher.stop();
    eventLoopMonitor.dispose();
  }
  if (shutdownFailures.length === 1) throw shutdownFailures[0];
  if (shutdownFailures.length > 1) {
    throw new AggregateError(shutdownFailures, 'ACP EOF shutdown failed');
  }
}

export function toStdioServer(server: McpServer): McpServerStdio | undefined {
  if ('command' in server && 'args' in server && 'env' in server) {
    return server as McpServerStdio;
  }
  return undefined;
}

export function toSseServer(
  server: McpServer,
): (McpServerSse & { type: 'sse' }) | undefined {
  if ('type' in server && server.type === 'sse') {
    return server as McpServerSse & { type: 'sse' };
  }
  return undefined;
}

export function toHttpServer(
  server: McpServer,
): (McpServerHttp & { type: 'http' }) | undefined {
  if ('type' in server && server.type === 'http') {
    return server as McpServerHttp & { type: 'http' };
  }
  return undefined;
}

/**
 * Parse `QWEN_SERVE_MCP_POOL_TRANSPORTS` env var. Comma-separated list
 * e.g. "stdio,websocket,http". Falls back to `POOLED_TRANSPORTS_DEFAULT`
 * on missing / malformed input. Unknown transport names are silently dropped.
 */
function parsePooledTransports(
  envValue: string | undefined,
): ReadonlySet<McpTransportKind> {
  if (!envValue || !envValue.trim()) return POOLED_TRANSPORTS_DEFAULT;
  const KNOWN: ReadonlySet<McpTransportKind> = new Set([
    'stdio',
    'websocket',
    'http',
    'sse',
  ]);
  const out = new Set<McpTransportKind>();
  for (const raw of envValue.split(',')) {
    const trimmed = raw.trim().toLowerCase();
    if (KNOWN.has(trimmed as McpTransportKind)) {
      out.add(trimmed as McpTransportKind);
    }
  }
  // Empty after parsing (all unknown) → fall back to defaults so an
  // operator typo doesn't silently disable the pool entirely.
  return out.size > 0 ? out : POOLED_TRANSPORTS_DEFAULT;
}

/**
 * Parse `QWEN_SERVE_MCP_POOL_DRAIN_MS` env var. Default 30000ms.
 * Bounded to [1000, 600000] (1s-10min).
 */
function parsePoolDrainMs(envValue: string | undefined): number {
  if (!envValue) return 30_000;
  // Reject input that contains anything other than digits. A unit
  // suffix or typo would silently truncate; strict regex prevents this.
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    process.stderr.write(
      `qwen serve: QWEN_SERVE_MCP_POOL_DRAIN_MS=${JSON.stringify(envValue)} ` +
        `is not a valid integer; using default 30000ms.\n`,
    );
    return 30_000;
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n)) return 30_000;
  return Math.min(600_000, Math.max(1_000, n));
}

/**
 * Construct the workspace-scoped MCP budget controller from env vars.
 * Returns `undefined` when budget is unset or `off` mode. The pool
 * invokes `hold`/`drop`; this helper produces the controller
 * and wires the event callback.
 */
export function createWorkspaceMcpBudget(
  onEvent: (event: McpBudgetEvent) => void,
): WorkspaceMcpBudget | undefined {
  const rawBudget = process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
  const rawMode = process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  // Match `McpClientManager.readBudgetFromEnv`'s parsing exactly: only plain
  // decimal digits set a budget. A loose `Number(...)` would silently accept
  // `0x10`=16, `1e2`=100, and `1.0`=1 (all pass `isInteger`); the strict
  // `/^\d+$/` + `isSafeInteger` check rejects them so the pool and the manager
  // honor the same env values.
  let budget: number | undefined;
  if (rawBudget !== undefined && rawBudget !== '') {
    const trimmed = rawBudget.trim();
    const parsed = Number(trimmed);
    if (/^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) && parsed > 0) {
      budget = parsed;
    } else {
      process.stderr.write(
        `qwen serve: ignoring invalid QWEN_SERVE_MCP_CLIENT_BUDGET=` +
          `'${rawBudget}' (expected positive integer); ` +
          `MCP budget enforcement disabled for this child.\n`,
      );
    }
  }
  const mode: McpBudgetMode = (() => {
    if (rawMode === 'enforce' || rawMode === 'warn' || rawMode === 'off') {
      return rawMode;
    }
    return budget !== undefined ? 'warn' : 'off';
  })();
  if (mode === 'off' || budget === undefined) {
    return undefined;
  }
  return new WorkspaceMcpBudget({
    clientBudget: budget,
    mode,
    onEvent,
  });
}

const MAX_ACP_SESSION_PAGE_SIZE = 100;

function normalizeAcpSessionListSize(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return undefined;
  }
  return Math.min(Math.max(value, 1), MAX_ACP_SESSION_PAGE_SIZE);
}

function parseAcpSessionListCursor(
  value: string | null | undefined,
): number | string | undefined {
  if (value == null || value === '') return undefined;
  const trimmed = value.trim();
  // Composite cursors ("<mtime>|<name>") are minted by listSessions when a page
  // ends inside a group of files sharing an mtime; they must survive the round
  // trip or the client cannot fetch page 2.
  const separator = trimmed.indexOf('|');
  if (separator > 0 && separator < trimmed.length - 1) {
    const mtime = Number(trimmed.slice(0, separator));
    if (Number.isFinite(mtime) && mtime >= 0) return trimmed;
  }
  const parsedCursor = Number(trimmed);
  if (
    trimmed === '' ||
    !Number.isFinite(parsedCursor) ||
    parsedCursor < 0 ||
    parsedCursor > Number.MAX_SAFE_INTEGER
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid cursor: "${value}" is not a valid cursor`,
    );
  }
  return parsedCursor;
}

interface TranscriptReplayConfigCacheEntry {
  settings: LoadedSettings;
  config?: Config;
  pending?: Promise<Config>;
}

interface PendingMcpAuthentication {
  started: Promise<{
    authUrl: string;
    messages: string[];
  }>;
}

interface ActivePromptCall {
  controller: AbortController;
  settled: Promise<void>;
}

function isOwnerOnlyDirectory(stats: Stats): boolean {
  if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
  if (process.platform === 'win32') {
    // Node's fs.Stats exposes no ownership or permission bits on Windows, so
    // the POSIX mode/uid check has no equivalent here. Containment then rests
    // on the structural checks around this predicate — symlink rejection and
    // dev/ino identity across the realpath round trip — the same trade-off
    // serve/live/discovery.ts already makes on this platform.
    return true;
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    return false;
  }
  return (stats.mode & 0o077) === 0;
}

/**
 * Deliberately local, NOT the module's `hasRootIdentity`: the wire
 * expectation payload `{ device, inode }` carries no `inodeVerifiable`
 * field, so verifiability must keep being derived from `inode !== 0` here
 * (the parser admits only safe integers >= 0, so the two derivations
 * coincide). The comparison itself must stay in lockstep with
 * `hasRootIdentity` in utils/conversation-directory-identity.ts.
 */
function hasExpectedManagedDirectoryIdentity(
  stats: Stats,
  expected: { device: number; inode: number },
): boolean {
  const inodeVerifiable = hasVerifiableInode(stats.ino);
  return (
    stats.dev === expected.device &&
    inodeVerifiable === (expected.inode !== 0) &&
    (!inodeVerifiable || stats.ino === expected.inode)
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isManagedConversationPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    path.isAbsolute(value)
  );
}

function isManagedConversationIdentityNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseConversationDirectoryExpectation(
  value: unknown,
): BridgeConversationDirectoryExpectation | undefined {
  if (value === undefined) return undefined;
  if (
    !isObjectRecord(value) ||
    !hasOnlyKeys(value, ['canonicalSessionId', 'root', 'child'])
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid managed conversation directory expectation',
    );
  }
  const canonicalSessionId = value['canonicalSessionId'];
  const root = value['root'];
  const child = value['child'];
  const parsedSessionId = parseCallerSuppliedSessionId(canonicalSessionId);
  if (
    parsedSessionId.kind !== 'valid' ||
    parsedSessionId.sessionId !== canonicalSessionId ||
    !isObjectRecord(root) ||
    !hasOnlyKeys(root, ['canonicalPath', 'device', 'inode']) ||
    !isManagedConversationPath(root['canonicalPath']) ||
    !isManagedConversationIdentityNumber(root['device']) ||
    !isManagedConversationIdentityNumber(root['inode']) ||
    !isObjectRecord(child) ||
    !hasOnlyKeys(child, ['name', 'canonicalPath', 'device', 'inode']) ||
    typeof child['name'] !== 'string' ||
    child['name'] !== getConversationDirectoryName(canonicalSessionId) ||
    !isManagedConversationPath(child['canonicalPath']) ||
    !isManagedConversationIdentityNumber(child['device']) ||
    !isManagedConversationIdentityNumber(child['inode']) ||
    !isSameConversationPath(
      path.dirname(child['canonicalPath']),
      root['canonicalPath'],
    ) ||
    path.basename(child['canonicalPath']) !== child['name']
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid managed conversation directory expectation',
    );
  }
  return {
    canonicalSessionId,
    root: {
      canonicalPath: root['canonicalPath'],
      device: root['device'],
      inode: root['inode'],
    },
    child: {
      name: child['name'],
      canonicalPath: child['canonicalPath'],
      device: child['device'],
      inode: child['inode'],
    },
  };
}

function managedConversationDirectoryError(missing: boolean): RequestError {
  return new RequestError(
    -32004,
    missing
      ? 'The standalone working directory is missing.'
      : 'The standalone working directory identity is compromised.',
    {
      errorKind: missing
        ? 'working_directory_missing'
        : 'working_directory_compromised',
    },
  );
}

async function assertManagedConversationDirectoryIdentity(
  expectation: BridgeConversationDirectoryExpectation,
): Promise<void> {
  let rootBefore: Stats;
  let canonicalRoot: string;
  let rootAfter: Stats;
  try {
    rootBefore = await fs.lstat(expectation.root.canonicalPath);
    canonicalRoot = await fs.realpath(expectation.root.canonicalPath);
    rootAfter = await fs.lstat(canonicalRoot);
  } catch (error) {
    throw managedConversationDirectoryError(
      (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
  }
  if (
    !isOwnerOnlyDirectory(rootBefore) ||
    !isOwnerOnlyDirectory(rootAfter) ||
    !isSameConversationPath(canonicalRoot, expectation.root.canonicalPath) ||
    !hasExpectedManagedDirectoryIdentity(rootBefore, expectation.root) ||
    !hasExpectedManagedDirectoryIdentity(rootAfter, expectation.root)
  ) {
    throw managedConversationDirectoryError(false);
  }

  let childBefore: Stats;
  let canonicalChild: string;
  let childAfter: Stats;
  try {
    childBefore = await fs.lstat(expectation.child.canonicalPath);
    canonicalChild = await fs.realpath(expectation.child.canonicalPath);
    childAfter = await fs.lstat(canonicalChild);
  } catch (error) {
    throw managedConversationDirectoryError(
      (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
  }
  if (
    !isOwnerOnlyDirectory(childBefore) ||
    !isOwnerOnlyDirectory(childAfter) ||
    !isSameConversationPath(canonicalChild, expectation.child.canonicalPath) ||
    !hasExpectedManagedDirectoryIdentity(childBefore, expectation.child) ||
    !hasExpectedManagedDirectoryIdentity(childAfter, expectation.child)
  ) {
    throw managedConversationDirectoryError(false);
  }
}

function hasEffectiveDisablingRequestOverride(
  generation: Pick<
    ContentGeneratorConfig,
    | 'samplingParams'
    | 'extra_body'
    | 'authType'
    | 'model'
    | 'baseUrl'
    | 'reasoning'
    | 'thinkingMandatory'
  >,
  options: {
    modelReasoning?: ModelReasoningConfiguration;
    mandatory?: boolean;
  } = {},
): boolean {
  const responsesWire = generation.authType === AuthType.USE_OPENAI_RESPONSES;
  // Provider buildRequest spreads extra_body over samplingParams, including
  // whole nested objects, so only the merged top layer is effective. The
  // Responses wire ignores samplingParams except sampling scalars and strips
  // extra_body.enable_thinking / thinking_budget.
  const override: Record<string, unknown> = {
    ...(responsesWire ? {} : (generation.samplingParams ?? {})),
    ...(generation.extra_body ?? {}),
  };
  if (responsesWire) {
    delete override['enable_thinking'];
    delete override['thinking_budget'];
  }
  const thinkingEnabledDisabled = (() => {
    const thinking = override['thinking'];
    return isObjectRecord(thinking) && thinking['enabled'] === false;
  })();
  if (options.mandatory && !responsesWire) {
    // The Chat mandatory-thinking rewrite strips or restores every other
    // disable shape, while GLM's raw thinking.enabled is forwarded untouched.
    return thinkingEnabledDisabled;
  }
  if (override['enable_thinking'] === false) return true;
  if (override['reasoning_effort'] === 'none') {
    const legacyDashScopeQwen =
      !responsesWire &&
      isDashScopeProvider(generation) &&
      override['thinking_budget'] !== undefined &&
      (() => {
        const model = getRequestModel(generation);
        if (!isQwenReasoningModel(model)) return false;
        if (options.modelReasoning?.profile) {
          return options.modelReasoning.profile !== 'dashscope-effort';
        }
        return !isTieredEffortWireModel(model, options.modelReasoning);
      })();
    if (!legacyDashScopeQwen) return true;
  }
  const reasoning = override['reasoning'];
  const responsesHasExplicitEffort =
    responsesWire &&
    isObjectRecord(generation.reasoning) &&
    typeof generation.reasoning['effort'] === 'string';
  if (
    !responsesHasExplicitEffort &&
    (reasoning === false ||
      (isObjectRecord(reasoning) &&
        (reasoning['enabled'] === false || reasoning['effort'] === 'none')))
  ) {
    return true;
  }
  const thinking = override['thinking'];
  if (
    isObjectRecord(thinking) &&
    (thinking['type'] === 'disabled' || thinking['enabled'] === false)
  ) {
    return true;
  }
  const chatTemplateKwargs = override['chat_template_kwargs'];
  if (
    isObjectRecord(chatTemplateKwargs) &&
    chatTemplateKwargs['enable_thinking'] === false
  ) {
    return true;
  }
  return false;
}

class QwenAgent implements Agent {
  private readonly workspaceSettings: LoadedSettings;
  private emittedConfigWarnings?: Set<string>;
  private readonly turnSkillLeases = new TurnSkillLeases();
  private sessions: Map<string, Session> = new Map();
  private readonly idleHibernationManager: IdleSessionHibernationManager;
  /**
   * Cross-session messaging for every session this process hosts.
   *
   * One inbox, not one per session: the address is a socket, the sessions
   * are told apart by the `toSessionId` every sender pins on its frame,
   * and binding a socket per session would multiply file descriptors by
   * the session count for no added reach.
   *
   * Inbound messages the gate would hold are refused immediately. ACP
   * clients have no hold list to present to the user.
   */
  private peerMessagingStart: Promise<PeerMessaging | null> | null = null;
  // Set by closePeerMessaging: a retry must not resurrect an inbox after
  // teardown ran.
  private peerMessagingClosed = false;
  private peerMessagingClose: Promise<void> | undefined;
  private readonly pendingPeerExpiries = new Set<Promise<void>>();
  /**
   * Sessions already given a record. A session is published once, but a
   * reload can hand the same id back through the same path, and two
   * records for one session would be two names for it in every listing.
   */
  private readonly registeredSessions = new Set<string>();
  private inboxAddress: { ipcPath: string; ipcToken: string } | null = null;
  private modelProviderReloadRevision = 0;
  private generatedUiReloadRevision = 0;
  private hooksReloadRevision = 0;
  private modelPreferencesReloadRevision = 0;
  private readonly generatedUiReloads = new WeakMap<
    Session,
    { enabled: boolean; completion: Promise<boolean> }
  >();
  private readonly historyMutationTails = new Map<string, Promise<void>>();
  private readonly startingSessionIds = new Set<string>();
  /**
   * R7-10: workflow registries of sessions already removed from
   * `this.sessions` whose runs have not finished settling. Consulted by
   * `isWorkflowRunLiveOutsideSession` so a delete-history cannot delete
   * an orphaned live run out from under itself. Pruned as they drain.
   */
  private readonly detachedWorkflowRegistries = new Set<WorkflowRunRegistry>();
  private readonly workflowRecoveryCompleted = new WeakSet<Session>();
  private readonly workflowRecoveryInFlight = new Map<
    string,
    ReturnType<typeof claimInterruptedWorkflowRuns>
  >();
  private activePromptCalls = new Map<string, Set<ActivePromptCall>>();
  private workspaceMcpDiscoveryConfig: Config | undefined;
  private workspaceMcpDiscoveryPromise: Promise<void> | undefined;
  private workspaceMcpDiscoveryError: string | undefined;
  private readonly workspaceExtensionStatusRefreshes = new Map<
    boolean,
    Promise<void>
  >();
  private readonly pendingMcpAuthentications = new Map<
    string,
    PendingMcpAuthentication
  >();
  private readonly mcpAuthenticationResults = new Map<
    string,
    { state: 'succeeded' | 'failed'; error?: string }
  >();
  private readonly generationControllers = new Map<
    string,
    { sessionId: string; controller: AbortController }
  >();
  private readonly workspaceGenerationControllers = new Map<
    string,
    AbortController
  >();
  private readonly sessionTitleSuggestionControllers = new Map<
    string,
    AbortController
  >();
  private readonly transcriptReplayConfigCache = new Map<
    string,
    TranscriptReplayConfigCacheEntry
  >();
  private readonly pendingConfigCleanup = new Map<string, Set<Config>>();
  private readonly initializingConfigs = new Set<Config>();
  private readonly initializingHookConfigs = new Set<Config>();
  private sessionWorkflowEnabledOverride: boolean | undefined;
  /**
   * The last file-derived approval mode each live session actually
   * converged on, seeded with the session's boot-derived mode at
   * publication. `workspaceReload` compares the reloaded disk value against
   * this — not against each session's live mode — because approval mode has
   * writers (`ExitPlanModeTool` approved plan exits, ACP `session/set_mode`,
   * the `sessionApprovalMode` ext) that do not update workspace settings,
   * so a live session legitimately diverges from the file mid-workflow and
   * an unchanged file must not clobber those transitions. The record lives
   * on the daemon so it survives a `this.settings` cache swap, and per
   * session because one daemon-wide baseline cannot represent a partially
   * applied convergence: while a session skipped mid-flip still waits for
   * its value, the file can round-trip back to the old baseline and strand
   * the already-flipped sessions on the intermediate mode. An entry advances
   * only when that session successfully converges, so skipped sessions and
   * failed applies retry on the next reload, and an unparseable file value
   * (undefined fold) is never recorded.
   */
  private readonly sessionApprovalModeConverged = new Map<
    string,
    ApprovalMode
  >();
  private managedShuttingDown = false;
  private shutdownPrepared = false;
  private workflowAncestorTrustConnected = true;
  private readonly workflowAncestorTrustCwdEpochs = new WeakMap<
    Config,
    number
  >();
  /**
   * A workspace change is being applied. New prompts wait for it, so no turn
   * is admitted under the revision the change replaces.
   */
  private workspaceChangeInFlight = 0;
  /**
   * The reasons this Managed engine admits no new work: one per Runtime
   * worker stop nobody could prove, lifted by the same reason once the
   * group's death is proven.
   */
  private readonly managedEngineQuarantineReasons = new Set<Error>();

  private setManagedEngineQuarantine(
    quarantined: boolean,
    reason: Error,
  ): void {
    if (quarantined) {
      this.managedEngineQuarantineReasons.add(reason);
      debugLogger.error(
        '[ACP] Managed engine quarantined; no new Managed sessions:',
        reason,
      );
    } else if (this.managedEngineQuarantineReasons.delete(reason)) {
      debugLogger.debug(
        `[ACP] Managed engine quarantine lifted: ${reason.message}`,
      );
    }
  }
  private clientCapabilities: ClientCapabilities | undefined;
  /** Set once the daemon negotiates active-work reporting; one per channel. */
  private activeWorkReporter: ActiveWorkReporter | undefined;
  private unsubscribeModelRouteHealth: (() => void) | undefined;
  private privateParentState:
    | 'uninitialized'
    | 'trusted'
    | 'untrusted'
    | 'rejected' = 'uninitialized';
  // CPU-usage delta baseline for the daemon's `workspaceResource` extMethod
  // (Daemon Status child-resource chart). The daemon polls this at a fixed
  // cadence, so successive calls form a clean delta window independent of tool
  // activity. Init is guarded — `process.cpuUsage()` can throw in restricted
  // containers.
  private readonly childCpuCoreCount =
    os.availableParallelism?.() ?? os.cpus().length ?? 1;
  private prevChildCpu: NodeJS.CpuUsage | null = (() => {
    try {
      return process.cpuUsage();
    } catch {
      // null (not {0,0}) so the first successful poll skips the delta instead
      // of billing the since-start total as one window — mirrors the daemon's
      // own safeCpuUsage() null-on-failure contract.
      return null;
    }
  })();
  private prevChildCpuAt = Date.now();
  /**
   * Lifetime old-generation high-water marks, for the daemon's
   * `workspaceResource` poll. `undefined` outside a daemon-spawned child — see
   * {@link shouldProbeChildHeap} for why the gate is where it is.
   *
   * Started at construction rather than on the first poll: the peaks that
   * matter include the ones reached before anyone asks.
   */
  private readonly childHeapProbe: ChildHeapProbe | undefined =
    shouldProbeChildHeap(process.env) ? startChildHeapProbe() : undefined;

  /**
   * Workspace-shared MCP transport pool. Eagerly constructed; lazy
   * w.r.t. actual MCP work — spawns nothing until `pool.acquire`.
   *
   * `undefined` when `QWEN_SERVE_NO_MCP_POOL=1` (kill switch); sessions
   * then fall back to per-session McpClient spawn.
   */
  private readonly mcpPool?: McpTransportPool;

  /**
   * Workspace-scoped MCP budget controller. Constructed alongside
   * `mcpPool` when `--mcp-client-budget=N` is configured. `undefined`
   * when no budget is configured or pool kill switch is on.
   */
  private readonly workspaceMcpBudget?: WorkspaceMcpBudget;

  getActiveSessions(): Session[] {
    return [...this.sessions.values()];
  }

  isTrustedManagedParent(): boolean {
    return this.privateParentState === 'trusted';
  }

  private shouldDeferRecoveredShellReports(
    provisionalStandalone: boolean,
  ): boolean {
    return (
      this.isTrustedManagedParent() &&
      this.clientCapabilities?._meta?.[
        RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY
      ] === true &&
      !provisionalStandalone
    );
  }

  private assertManagedSessionAdmission(engine?: SessionExecutionEngine): void {
    if (
      this.expectedPrivateParentCapability !== undefined &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Private ACP parent is not initialized',
      );
    }
    if (this.managedShuttingDown) {
      throw new SessionWriterUnavailableError();
    }
    if (engine === 'managed') {
      const quarantine = this.managedEngineQuarantineReasons
        .values()
        .next().value;
      if (quarantine !== undefined) {
        const extra =
          this.managedEngineQuarantineReasons.size > 1
            ? `; ${this.managedEngineQuarantineReasons.size - 1} more reason(s) awaiting proof`
            : '';
        throw new RequestError(
          -32024,
          `The Managed engine is quarantined: a Runtime worker's stop could not be proven (${managedQuarantineSummary(quarantine)}${extra}).`,
          { errorKind: 'managed_engine_quarantined' },
        );
      }
    }
  }

  private async runExclusiveHistoryMutation<T>(
    sessionId: string,
    operation: () => Promise<T>,
    waitTimeoutMs?: number,
    waitDisplayTimeoutMs?: number,
  ): Promise<T> {
    const previous =
      this.historyMutationTails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => gate);
    this.historyMutationTails.set(sessionId, current);
    try {
      if (waitTimeoutMs === undefined) {
        await previous;
      } else {
        await waitForSessionDrain(
          previous,
          waitTimeoutMs,
          'close',
          waitDisplayTimeoutMs,
        );
      }
    } catch (error) {
      release();
      void current.then(() => {
        if (this.historyMutationTails.get(sessionId) === current) {
          this.historyMutationTails.delete(sessionId);
        }
      });
      throw error;
    }
    try {
      return await operation();
    } finally {
      release();
      if (this.historyMutationTails.get(sessionId) === current) {
        this.historyMutationTails.delete(sessionId);
      }
    }
  }

  private rejectUnsupportedGuardedHiddenAgent(operation: string): void {
    if (
      this.managedToolInvocationGuard &&
      this.externalToolGuardProviderAttached
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Managed external tool guard v1 does not support ${operation}.`,
      );
    }
  }

  applyHooksReloadToKnownConfigs(
    reloadPrimaryFromDisk = false,
  ): Promise<Set<Config>> {
    this.hooksReloadRevision += 1;
    if (this.config.getShellExecutionSandbox?.())
      return Promise.resolve(new Set<Config>());
    const primarySettings = reloadPrimaryFromDisk
      ? loadRequestSettings(sessionWorkspaceRoot(this.config))
      : this.settings;
    return applyHooksReloadToConfigs(
      this.config,
      primarySettings,
      [
        ...this.initializingHookConfigs,
        ...[...this.sessions.values()].map((session) => session.getConfig()),
      ],
      (config) => loadRequestSettings(sessionWorkspaceRoot(config)),
    );
  }

  beginManagedShutdown(): {
    configs: Config[];
    writerShutdown: Promise<void>;
  } {
    if (!this.isTrustedManagedParent()) {
      throw new Error('Managed shutdown requires a trusted private parent');
    }
    this.managedShuttingDown = true;
    const daemonShutdown = this.shutdownPrepared;
    const reason = shutdownInterruptionReason(daemonShutdown);
    for (const generation of this.generationControllers.values()) {
      generation.controller.abort();
    }
    this.generationControllers.clear();
    abortControllerMaps(
      this.workspaceGenerationControllers,
      this.sessionTitleSuggestionControllers,
    );

    const configs = new Set<Config>([this.config, ...this.initializingConfigs]);
    for (const session of this.sessions.values()) {
      try {
        session.beginCloseIfAvailable(daemonShutdown ? 'shutdown' : undefined);
      } catch (error) {
        debugLogger.debug(
          `Session ${session.getId()} admission close during managed shutdown failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      session.cancelMcpAppCalls();
      void session.cancelPendingPrompt().catch((error) => {
        debugLogger.debug(
          `Session ${session.getId()} cancel during managed shutdown failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      configs.add(session.getConfig());
    }
    for (const pending of this.pendingConfigCleanup.values()) {
      for (const config of pending) configs.add(config);
    }

    const configList = [...configs];
    const writerTerminals: Array<Promise<void>> = [];
    for (const config of configList) {
      config.getBackgroundShellRegistry?.()?.abortAll?.(reason);
      // A Managed session's Runtime worker stops before its log is handed
      // off, so no call outlives the log; other writers close at once.
      if (config.getSessionExecutionEngine?.() === 'managed') {
        writerTerminals.push(
          Promise.resolve()
            .then(() => config.closeManagedRuntime())
            .catch((error: unknown) => {
              debugLogger.error(
                '[ACP] Managed Runtime worker shutdown error:',
                error,
              );
            })
            .then(() => config.closeSessionWriter({ handoff: true })),
        );
        continue;
      }
      try {
        writerTerminals.push(config.closeSessionWriter({ handoff: true }));
      } catch (error) {
        writerTerminals.push(Promise.reject(error));
      }
    }
    const writerShutdown = Promise.allSettled(writerTerminals).then(
      (results) => {
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length > 0) {
          throw new AggregateError(
            failures,
            'Managed session writer shutdown failed',
          );
        }
      },
    );
    return { configs: configList, writerShutdown };
  }

  async finishManagedShutdown(configs: Config[]): Promise<void> {
    const failures: unknown[] = [];
    // Ahead of the session teardown below: the expiry receipts an inbox
    // owes its senders travel over the socket, and its own record clear
    // is a patch the records must still be there for.
    await this.closePeerMessaging();
    for (const [sessionId, session] of [...this.sessions]) {
      await this.removeStoredSessionEntry(sessionId, session, failures, {
        shutdownConfig: false,
      });
    }
    await Promise.all(this.pendingPeerExpiries);
    const results = await Promise.allSettled(
      configs.map((config) =>
        config.shutdown({
          shutdownTelemetry: false,
          skipSessionWriter: true,
          strictResourceCleanup: true,
        }),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    this.initializingConfigs.clear();
    this.initializingHookConfigs.clear();
    this.pendingConfigCleanup.clear();
    this.disposeTranscriptReplayConfigs();
    this.workspaceSessionCache.dispose();
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Managed session cleanup failed');
    }
  }

  private getWorkspaceMcpConfig(serverName?: string): Config {
    if (
      serverName &&
      this.config.getRuntimeMcpServers?.()[serverName] !== undefined
    ) {
      return this.config;
    }
    return this.workspaceMcpDiscoveryConfig ?? this.config;
  }

  private refreshBootstrapExtensionStatus(skillsOnly = false): Promise<void> {
    const inFlight = this.workspaceExtensionStatusRefreshes.get(skillsOnly);
    if (inFlight) return inFlight;

    const promise = (async () => {
      const errors: unknown[] = [];
      if (skillsOnly) {
        try {
          if (
            !this.workspaceSettings.reloadScopeFromDisk(SettingScope.Workspace)
          ) {
            throw new Error('Failed to reload workspace skill settings');
          }
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await this.config.getExtensionManager().refreshCache();
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.ensureBootstrapSkillManager(this.config);
        await this.config
          .getSkillManager()
          ?.refreshCache(skillsOnly ? { throwOnError: true } : undefined);
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          'Bootstrap extension status refresh failed',
        );
      }
    })();
    this.workspaceExtensionStatusRefreshes.set(skillsOnly, promise);
    const clear = () => {
      if (this.workspaceExtensionStatusRefreshes.get(skillsOnly) === promise) {
        this.workspaceExtensionStatusRefreshes.delete(skillsOnly);
      }
    };
    void promise.then(clear, clear);
    return promise;
  }

  private getLiveMcpConfigs(serverName: string): Config[] {
    return [
      ...new Set([
        this.getWorkspaceMcpConfig(serverName),
        this.config,
        ...this.getActiveSessions().map((session) => session.getConfig()),
      ]),
    ].filter((config) => Boolean(config.getMcpServers()?.[serverName]));
  }

  private async reconcileMcpServerAcrossLiveConfigs(
    serverName: string,
    operation: 'discover' | 'disable' | 'disconnect',
  ): Promise<void> {
    const errors: unknown[] = [];
    for (const config of this.getLiveMcpConfigs(serverName)) {
      try {
        const registry = config.getToolRegistry();
        if (operation === 'discover') {
          await registry?.discoverToolsForServer(serverName);
          const llmClient = config.getLlmClient?.();
          if (llmClient?.isInitialized?.()) {
            await llmClient.setTools?.();
          }
        } else if (operation === 'disable') {
          await registry?.disableMcpServer(serverName);
        } else {
          await registry?.disconnectServer(serverName);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      const details = errors
        .map((error) =>
          error instanceof Error ? error.message : String(error),
        )
        .join('; ');
      throw new AggregateError(
        errors,
        `Failed to synchronize MCP server ${JSON.stringify(serverName)}: ${details}`,
      );
    }
  }

  private getMcpServerStatus(config: Config, serverName: string) {
    const manager = config.getToolRegistry()?.getMcpClientManager() as
      | { getServerStatus?: (name: string) => MCPServerStatus }
      | undefined;
    return (
      manager?.getServerStatus?.(serverName) ?? getMCPServerStatus(serverName)
    );
  }

  private async reconnectMissingMcpServer(serverName: string): Promise<void> {
    const finish = this.mcpPool?.beginManualReconnect(serverName);
    try {
      await this.reconcileMcpServerAcrossLiveConfigs(serverName, 'discover');
    } finally {
      finish?.();
    }
  }

  private enqueueWorkspaceMcpDiscovery(
    label: string,
    run: () => Promise<void>,
  ): { accepted: boolean } {
    const previous = this.workspaceMcpDiscoveryPromise ?? Promise.resolve();
    const tracked = previous
      .then(async () => {
        this.workspaceMcpDiscoveryError = undefined;
        await run();
      })
      .catch((err: unknown) => {
        this.workspaceMcpDiscoveryError =
          err instanceof Error ? err.message : String(err);
        debugLogger.error(
          `Workspace MCP ${label} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        if (this.workspaceMcpDiscoveryPromise === tracked) {
          this.workspaceMcpDiscoveryPromise = undefined;
        }
      });
    this.workspaceMcpDiscoveryPromise = tracked;
    return { accepted: true };
  }

  private async createWorkspaceMcpDiscoveryConfig(
    settings: LoadedSettings,
  ): Promise<void> {
    if (this.workspaceMcpDiscoveryConfig) return;
    return sessionIdContext.run('workspace-mcp-discovery', async () => {
      const cwd = this.config.getTargetDir();
      const config = await this.runWithPinnedRuntimeBaseDir(settings, cwd, () =>
        loadCliConfig(
          settings.merged,
          {
            ...this.argv,
            sessionId: 'workspace-mcp-discovery',
            experimentalLsp: false,
            resume: undefined,
            continue: false,
            chatRecording: false,
          },
          cwd,
          undefined,
          getSeparatedHookSettings(settings),
          buildDisabledSkillNamesProvider(settings),
          undefined,
          undefined,
          undefined,
          {
            lspDisabled: true,
            ...(this.expectedPrivateParentCapability === undefined
              ? {
                  workflowAncestorTrustProvider:
                    createLocalWorkflowAncestorTrustProvider(
                      getOperatorTrustSettings(settings),
                    ),
                }
              : {}),
          },
          buildEnabledSkillNamesProvider(settings),
        ),
      );
      config.setMcpTransportPool(this.mcpPool);
      try {
        await config.initialize({
          skipLlmInitialization: true,
          skipFileCheckpointing: true,
          skipHooks: true,
          skipSkillManager: true,
          skipMcpDiscovery: true,
          lenientToolWarmup: true,
        });
        const manager = config.getToolRegistry()?.getMcpClientManager();
        if (!manager) {
          throw new Error('MCP client manager is unavailable');
        }
        await manager.discoverAllMcpToolsIncremental(config);
        if (manager.getDiscoveryState() === MCPDiscoveryState.NOT_STARTED) {
          throw new Error(
            'MCP discovery did not start. The workspace may not be trusted.',
          );
        }
        this.workspaceMcpDiscoveryConfig = config;
      } catch (error) {
        try {
          await config.getToolRegistry()?.stop();
        } catch {
          // Preserve the initialization failure that made this config unusable.
        }
        throw error;
      }
    });
  }

  private initializeWorkspaceMcpDiscovery(): { accepted: boolean } {
    if (
      this.config.getShellExecutionSandbox?.() ||
      this.workspaceMcpDiscoveryConfig ||
      this.workspaceMcpDiscoveryPromise
    )
      return { accepted: false };
    return this.enqueueWorkspaceMcpDiscovery('initialization', async () => {
      const settings = loadSettings(this.config.getTargetDir(), {
        preserveInvalidWorkspaceSettings: true,
      });
      await this.createWorkspaceMcpDiscoveryConfig(settings);
    });
  }

  private reloadWorkspaceMcpDiscovery(
    options: {
      forceReconnectAll?: boolean;
      forceReconnectWhich?: string[];
    } = {},
  ): {
    accepted: boolean;
  } {
    if (this.config.getShellExecutionSandbox?.()) return { accepted: false };
    return this.enqueueWorkspaceMcpDiscovery('reload', async () => {
      const settings = loadSettings(this.config.getTargetDir(), {
        preserveInvalidWorkspaceSettings: true,
      });
      const discoveryConfig = this.workspaceMcpDiscoveryConfig;
      const sessions = this.getActiveSessions();
      const sessionConfigs = new Set(
        sessions.map((session) => session.getConfig()),
      );
      const liveConfigs = new Set([
        this.config,
        ...sessionConfigs,
        ...(discoveryConfig ? [discoveryConfig] : []),
      ]);
      const syncErrors: unknown[] = [];
      for (const config of liveConfigs) {
        try {
          // MCP settings and approvals belong to the workspace that admitted
          // the session. A session/cd only moves its working directory.
          const workspaceRoot = sessionConfigs.has(config)
            ? sessionWorkspaceRoot(config)
            : config.getTargetDir();
          // Same bare/safe guard as registerMcpHotReload (config/hot-reload.ts)
          // — each live Config in this Set may independently be bare/safe or
          // not, so the check is per-config, not hoisted outside the loop.
          // Without it, this control-endpoint reload path (workspaceMcpReload)
          // would fold settings.merged.mcpServers/mcp.allowed/excluded — LOCAL
          // state safe/bare mode is supposed to distrust — back into an
          // already-running safe/bare session, silently stranding or
          // filtering out the caller's own top-tier server. Same bug class as
          // the loadCliConfig (boot) and registerMcpHotReload (settings-file
          // watcher) fixes earlier in this PR, found here in the third
          // reload path.
          const isBareOrSafe = config.getBareMode() || config.isSafeMode();
          const mcpServers = isBareOrSafe
            ? { ...config.getTopTierMcpServers() }
            : assembleMcpServers(
                settings.merged.mcpServers,
                workspaceRoot,
                config.getTopTierMcpServers(),
              );
          const bootAllowed = config.getCliAllowedMcpServerNames();
          const gating = isBareOrSafe
            ? { allowed: bootAllowed ? [...bootAllowed] : undefined }
            : recomputeMcpGating(
                settings,
                mcpServers,
                workspaceRoot,
                bootAllowed,
                config.getApprovalMode() === ApprovalMode.YOLO,
              );
          await config.prepareMcpServersReload?.(mcpServers, gating.allowed, {
            excluded: gating.excluded,
            pending: gating.pending,
          });
          config.setExcludedMcpServers(gating.excluded ?? []);
          config.setAllowedMcpServers(gating.allowed);
          config.setPendingMcpServers(gating.pending);
          await config.reinitializeMcpServers(mcpServers);
          const llmClient = config.getLlmClient?.();
          if (llmClient?.isInitialized?.()) {
            await llmClient.setTools?.();
          }
        } catch (error) {
          syncErrors.push(error);
        } finally {
          // Policy can change even when reconnecting fails.
          for (const session of sessions) {
            if (session.getConfig() !== config) continue;
            void notifyDaemon(this.connection, CHILD_NOTIFICATIONS.mcpChanged, {
              sessionId: session.getId(),
            }).catch((error: unknown) => {
              debugLogger.debug(
                `MCP reload notification failed for session ${session.getId()}: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
          }
        }
      }
      if (!discoveryConfig) {
        try {
          await this.createWorkspaceMcpDiscoveryConfig(settings);
        } catch (error) {
          syncErrors.push(error);
        }
      }
      if (syncErrors.length > 0) {
        throw new AggregateError(
          syncErrors,
          'Failed to synchronize MCP settings with live sessions',
        );
      }
      if (
        options.forceReconnectAll === true ||
        options.forceReconnectWhich !== undefined
      ) {
        await this.forceReconnectWorkspaceMcp(options.forceReconnectWhich);
      }
    });
  }

  private async forceReconnectWorkspaceMcp(
    requestedServerNames?: readonly string[],
  ): Promise<void> {
    const serverNames = new Set<string>();
    for (const config of [
      this.workspaceMcpDiscoveryConfig,
      this.config,
      ...this.getActiveSessions().map((session) => session.getConfig()),
    ]) {
      for (const name of Object.keys(config?.getMcpServers() ?? {})) {
        serverNames.add(name);
      }
    }

    const selectedServerNames = requestedServerNames
      ? [...new Set(requestedServerNames)].filter((name) =>
          serverNames.has(name),
        )
      : [...serverNames];
    const errors: unknown[] = [];
    for (const serverName of selectedServerNames) {
      try {
        const poolHasEntries =
          (this.mcpPool?.getSnapshot().byName[serverName]?.entryCount ?? 0) > 0;
        if (this.mcpPool && poolHasEntries) {
          const results = await this.mcpPool.restartByName(serverName);
          const failed = results.find((result) => !result.restarted);
          if (failed) {
            throw new Error(
              `MCP server ${JSON.stringify(serverName)} failed to reconnect: ${failed.reason ?? 'unknown error'}`,
            );
          }
          await Promise.all(
            this.getLiveMcpConfigs(serverName).map(async (config) => {
              const llmClient = config.getLlmClient?.();
              if (llmClient?.isInitialized?.()) {
                await llmClient.setTools?.();
              }
            }),
          );
        } else {
          await this.reconnectMissingMcpServer(serverName);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Failed to force reconnect one or more MCP servers',
      );
    }
  }

  /**
   * Drain the workspace MCP transport pool. Called on shutdown so all
   * pool entries get a coordinated SIGTERM before process.exit. No-op
   * when pool is undefined (kill-switch mode).
   */
  async shutdownMcpPool(timeoutMs = 10_000): Promise<void> {
    if (!this.mcpPool) return;
    try {
      const result = await this.mcpPool.drainAll({ force: true, timeoutMs });
      if (result.forced > 0 || result.errors.length > 0) {
        debugLogger.warn(
          `MCP pool drain: ${result.drained} clean, ${result.forced} timed out, ` +
            `${result.errors.length} errors`,
        );
        throw new Error(
          `MCP pool drain incomplete: ${result.forced} forced, ${result.errors.length} errors`,
        );
      }
    } catch (err) {
      debugLogger.error(
        `MCP pool drainAll failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }

  private finalizeSessionUsageOnTeardown(
    sessionId: string,
    session: Session,
    cleanupErrors?: unknown[],
  ): void {
    let sessionConfig: ReturnType<Session['getConfig']> | undefined;
    try {
      sessionConfig =
        typeof session?.getConfig === 'function'
          ? session.getConfig()
          : undefined;
    } catch (error) {
      cleanupErrors?.push(error);
    }
    let activeSessionId: string | undefined;
    try {
      activeSessionId = sessionConfig?.getSessionId?.();
    } catch (error) {
      cleanupErrors?.push(error);
    }
    const sessionIdsToFinalize =
      activeSessionId && activeSessionId !== sessionId
        ? [sessionId, activeSessionId]
        : [sessionId];
    for (const id of sessionIdsToFinalize) {
      if (sessionConfig) {
        try {
          persistSessionUsageOnClose(sessionConfig, id);
        } catch (error) {
          cleanupErrors?.push(error);
        }
      }
      try {
        uiTelemetryService.removeSession(id);
      } catch (error) {
        cleanupErrors?.push(error);
      }
    }
  }

  private async removeStoredSessionEntry(
    sessionId: string,
    session: Session,
    cleanupErrors: unknown[] = [],
    options: { shutdownConfig?: boolean } = {},
  ): Promise<void> {
    if (this.sessions.get(sessionId) !== session) return;
    const unreadPeerMessages = session.takeQueuedPeerDeliveries();
    try {
      session.dispose();
    } catch (error) {
      cleanupErrors.push(error);
    }
    // The Mods' session.end runs while the Config still answers.
    try {
      await session.modsClosed;
    } catch (error) {
      cleanupErrors.push(error);
    }
    // Before the Config shuts down, which does not touch the registry:
    // a record left behind advertises a session that is gone, and peers
    // would keep addressing it until this process exits.
    this.registeredSessions.delete(sessionId);
    this.expireHostedPeerDeliveries(unreadPeerMessages);
    try {
      await session.getConfig().unregisterSessionRegistry();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (options.shutdownConfig !== false) {
      try {
        await session.getConfig().shutdown({ shutdownTelemetry: false });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      this.mcpPool?.releaseSession(sessionId);
    } catch (error) {
      cleanupErrors.push(error);
    }
    this.finalizeSessionUsageOnTeardown(sessionId, session, cleanupErrors);
    try {
      await this.turnSkillLeases.collect(sessionId, true);
    } catch (error) {
      cleanupErrors.push(error);
    }
    this.sessions.delete(sessionId);
    this.sessionApprovalModeConverged.delete(sessionId);
    // R7-10: the registry outlives the session map entry while its runs
    // settle. Keep it reachable so the liveness gate still sees them.
    // Retention is bookkeeping, not cleanup: a Config that cannot answer
    // must not turn a successful close into a shutdown failure.
    try {
      // Prune here as well as on the delete-history path: a daemon that
      // closes sessions mid-run but never deletes history would otherwise
      // retain every one of their registries for its whole lifetime.
      this.pruneDrainedWorkflowRegistries();
      const registry = session.getConfig().getWorkflowRunRegistry?.();
      if (registry && QwenAgent.isWorkflowRegistryDraining(registry)) {
        this.detachedWorkflowRegistries.add(registry);
      }
    } catch (error) {
      debugLogger.warn(
        `Session ${sessionId}: could not retain its workflow registry for liveness checks:`,
        error,
      );
    }
    // A Session missing from the next snapshot is how the daemon learns the
    // child released it — including when it never saw our close response.
    this.activeWorkReporter?.notifyChanged();
    if (cleanupErrors.length > 0) {
      debugLogger.warn(
        `Session ${sessionId} closed after ${cleanupErrors.length} cleanup failure(s): ${cleanupErrors
          .map((error) =>
            error instanceof Error ? error.message : String(error),
          )
          .join('; ')}`,
      );
    }
  }

  private async withLiveSessionRestore<T>(
    sessionId: string,
    session: Session,
    options: SelectiveSessionRestoreOptions,
    operation: (
      config: Config,
      projection: SessionLiveRestoreProjection | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    await session.recoverMessageDeletionContext();
    await session.assertCanStartTurn();
    const config = session.getConfig();
    const releaseGate = session.beginClose('gate');
    try {
      await waitForSessionDrain(
        session.waitForActiveTurnsToSettle(),
        SESSION_DRAIN_TIMEOUT_MS,
        'restore',
      );
      const recorder = config.getChatRecordingService();
      const readProjection = () =>
        config
          .getSessionService()
          .readLiveRestoreProjection(sessionId, options);
      const projection = recorder
        ? await recorder.runWithWriteBarrier(readProjection)
        : await readProjection();
      if (!projection) throw new SessionWriterUnavailableError();
      return await operation(config, projection);
    } catch (error) {
      throw mapSessionRestoreRequestError(error, sessionId);
    } finally {
      releaseGate();
    }
  }

  private async cleanupUnstoredConfig(config: Config): Promise<void> {
    const sessionId = config.getSessionId();
    const cleanupKey = this.pendingConfigCleanupKey(
      config.getSessionRuntimeBaseDir(),
      sessionId,
    );
    try {
      await shutdownSessionConfig(config);
    } catch (error) {
      this.initializingConfigs.delete(config);
      this.initializingHookConfigs.delete(config);
      const pending = this.pendingConfigCleanup.get(cleanupKey) ?? new Set();
      pending.add(config);
      this.pendingConfigCleanup.set(cleanupKey, pending);
      throw mapSessionWriterRequestError(error);
    }
    this.initializingConfigs.delete(config);
    this.initializingHookConfigs.delete(config);
    const pending = this.pendingConfigCleanup.get(cleanupKey);
    pending?.delete(config);
    if (pending?.size === 0) {
      this.pendingConfigCleanup.delete(cleanupKey);
    }
  }

  private async cleanupAfterRequestFailure(
    error: unknown,
    cleanup: () => Promise<void>,
    sessionId?: string,
  ): Promise<never> {
    try {
      await cleanup();
    } catch (cleanupError) {
      debugLogger.warn(
        `Session cleanup failed while preserving the original request error: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw sessionId
      ? mapSessionRestoreRequestError(error, sessionId)
      : mapSessionWriterRequestError(error);
  }

  private pendingConfigCleanupKey(
    runtimeBaseDir: string,
    sessionId: string,
  ): string {
    return `${path.resolve(runtimeBaseDir)}\0${sessionId}`;
  }

  private withSessionRestoreMeta<
    T extends { _meta?: Record<string, unknown> | null },
  >(
    session: Session | undefined,
    response: T,
    suppressQuestionHint: boolean,
  ): T {
    const backgroundTurn = session?.getBackgroundTurn?.();
    const hasRunningBackgroundTasks = session?.hasRunningBackgroundTasks?.();
    const generatedUi = session?.getConfig().getBundledGeneratedUiStatus?.();
    const automaticMemoryMeta = buildAutomaticMemoryMeta(
      session?.getConfig().getEffectiveAutomaticMemory?.(),
      session?.getConfig().getAutomaticMemoryPolicy?.() === 'off',
    );
    if (
      backgroundTurn ||
      hasRunningBackgroundTasks !== undefined ||
      generatedUi ||
      Object.keys(automaticMemoryMeta).length > 0
    ) {
      response = {
        ...response,
        _meta: {
          ...response._meta,
          ...(generatedUi ? { generatedUi } : {}),
          ...automaticMemoryMeta,
          ...(backgroundTurn ? { backgroundTurn } : {}),
          ...(hasRunningBackgroundTasks !== undefined
            ? { hasRunningBackgroundTasks }
            : {}),
        },
      };
    }
    if (suppressQuestionHint || this.argv.restoreAskUserQuestion !== true) {
      return response;
    }
    if (!session?.shouldHintAskUserQuestionRestore()) {
      return response;
    }
    return {
      ...response,
      _meta: {
        ...(response._meta && typeof response._meta === 'object'
          ? response._meta
          : {}),
        [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
      },
    };
  }

  private deferAutomaticWorkForRestore(
    meta: Record<string, unknown> | null | undefined,
  ): boolean {
    if (
      meta?.[DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY] !== true
    ) {
      return false;
    }
    if (!this.isTrustedManagedParent()) {
      throw RequestError.invalidParams(
        undefined,
        'Deferred worktree restoration requires a trusted private ACP parent',
      );
    }
    return true;
  }

  private async retryPendingConfigCleanup(
    runtimeBaseDir: string,
    requiredSessionId?: string,
  ): Promise<void> {
    const resolvedRuntimeBaseDir = path.resolve(runtimeBaseDir);
    const configs = new Set<Config>();
    for (const pending of this.pendingConfigCleanup.values()) {
      for (const config of pending) {
        if (
          path.resolve(config.getSessionRuntimeBaseDir()) ===
          resolvedRuntimeBaseDir
        ) {
          configs.add(config);
        }
      }
    }
    for (const config of configs) {
      try {
        await this.cleanupUnstoredConfig(config);
      } catch (error) {
        if (config.getSessionId() === requiredSessionId) throw error;
        debugLogger.warn(
          `Deferred Config cleanup retry failed for session ${config.getSessionId()}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async closeStoredSession(
    sessionId: string,
    opts?: {
      requireFlush?: boolean;
      skipTitleReanchor?: boolean;
      retirement?: boolean;
      drainTimeoutMs?: number;
      shutdownConfig?: boolean;
      waitForCloseGate?: boolean;
      /**
       * Close only if the Session holds no active work — the daemon's
       * automatic-cleanup path. Explicit close, kill, and shutdown leave this
       * unset and keep their force semantics.
       */
      onlyIfUnheld?: boolean;
      /**
       * Skip the #13004 memory flush — process teardown, where the design
       * record already counts skipped turns as lost. The generation aborts
       * below make the gate and drain return at once, so the flush would
       * otherwise spend almost the whole drain budget and hold exit open for it.
       */
      skipMemoryFlush?: boolean;
      cancelReason?: 'user';
    },
  ): Promise<{
    closed: boolean;
    holds: ActiveWorkHoldV1[];
    retirementUnavailable?: true;
  }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      if (opts?.retirement)
        throw new Error('Retirement requires a live native session');
      this.mcpPool?.releaseSession(sessionId);
      // Already gone is the outcome the caller wanted, not a refusal.
      return { closed: true, holds: [] };
    }

    const recorder = session.getConfig().getChatRecordingService();
    if (opts?.retirement && !recorder)
      return { closed: false, holds: [], retirementUnavailable: true };
    const requireFlush = opts?.requireFlush === true;
    if (requireFlush) {
      try {
        await recorder?.flush();
      } catch (error) {
        if (!opts?.retirement) throw error;
        debugLogger.warn(
          'Native retirement refused before close: recorder flush failed',
          error,
        );
        return { closed: false, holds: [], retirementUnavailable: true };
      }
    }
    const drainTimeoutMs = opts?.drainTimeoutMs ?? SESSION_DRAIN_TIMEOUT_MS;
    // The memory flush below spends only what the close budget has left: the
    // bridge sizes drainTimeoutMs under its own outer wait.
    const closeDeadline = Date.now() + drainTimeoutMs;
    const cancelClose = opts?.waitForCloseGate
      ? await beginSessionCloseAfterCurrentGate(session, drainTimeoutMs)
      : opts?.cancelReason === 'user'
        ? session.beginClose('user')
        : session.beginClose();
    const conditionalDrainDeadline = opts?.onlyIfUnheld
      ? Date.now() + drainTimeoutMs
      : undefined;
    // Reject known work before disturbing any active turn. The close gate
    // prevents new turns, but a turn that was already running can still settle
    // into a new hold while the drain below is in progress, so this early read
    // is an optimization rather than the final authorization.
    if (opts?.onlyIfUnheld) {
      const holds = session.collectActiveWorkHolds({
        includeScheduledTasks: true,
      });
      if (holds.length > 0) {
        cancelClose();
        return { closed: false, holds };
      }
    }
    let removedFromStore = false;
    try {
      if (opts?.onlyIfUnheld) {
        // Let the turn that already owned the gate settle without cancelling
        // queues or stopping schedulers. It may create a hold while settling;
        // a refusal must leave the retained Session untouched.
        await waitForSessionDrain(
          session.waitForActiveTurnsToSettle(),
          drainTimeoutMs,
          'close',
        );
        const holds = session.collectActiveWorkHolds({
          includeScheduledTasks: true,
        });
        if (holds.length > 0) {
          return { closed: false, holds };
        }
      }

      const abortReason = getPromptCancelAbortReason({
        [PROMPT_CANCEL_REASON_META_KEY]: opts?.cancelReason ?? 'interrupted',
      });
      for (const call of this.activePromptCalls.get(sessionId) ?? []) {
        session.cancelPromptAdmission(call.controller, abortReason);
      }
      for (const [requestId, generation] of this.generationControllers) {
        if (generation.sessionId !== sessionId) continue;
        generation.controller.abort(abortReason);
        this.generationControllers.delete(requestId);
      }
      await waitForSessionDrain(
        (async () => {
          try {
            session.cancelMcpAppCalls();
            await session.cancelPendingPrompt();
          } catch (err) {
            debugLogger.debug(
              `Session ${sessionId} cancel during close failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          await session.waitForActiveTurnsToSettle();
        })(),
        conditionalDrainDeadline === undefined
          ? drainTimeoutMs
          : Math.max(1, conditionalDrainDeadline - Date.now()),
        'close',
        // Report the shared budget, not the phase-2 residue — a residue like
        // "1ms" hides that the settle phase consumed the budget and sends
        // oncall grepping for a timeout setting that does not exist.
        drainTimeoutMs,
      );

      // Turns are settled; extract any the #13004 cadence skipped before the
      // session (and its cache-safe params) goes away, within what remains of
      // the close budget. No-op unless pending.
      const flushBudgetMs = closeDeadline - Date.now();
      if (!opts?.skipMemoryFlush) {
        const closingConfig = session.getConfig();
        const closingSessionId = closingConfig.getSessionId();
        const memoryManager = closingConfig.getMemoryManager?.();
        if (flushBudgetMs > 0) {
          await memoryManager?.flushPendingExtract?.(
            closingSessionId,
            flushBudgetMs,
          );
        } else {
          // A close has no later boundary to retry at, so parked turns are
          // lost here. Report the drop with its owed count instead of letting
          // it vanish behind an exhausted budget.
          const owedTurns =
            memoryManager?.pendingExtractTurns?.(closingSessionId) ?? 0;
          if (owedTurns > 0) {
            debugLogger.warn(
              `#13004: dropped the close auto-memory flush because the close budget was exhausted; ${owedTurns} skipped turn(s) are lost at this boundary.`,
              {
                sessionId: closingSessionId,
                reason: 'close_budget_exhausted',
                owedTurns,
                flushBudgetMs,
              },
            );
          }
        }
      }

      const blockedByHolds = await this.runExclusiveHistoryMutation(
        sessionId,
        async () => {
          if (this.sessions.get(sessionId) !== session) {
            if (opts?.retirement)
              throw new Error('Native session changed during retirement');
            removedFromStore = true;
            return undefined;
          }

          // Existing out-of-scope work such as a cron turn may have
          // registered a background shell while it drained. Re-check after
          // every active turn has settled, while both the close gate and the
          // history-mutation gate still block destructive races.
          if (opts?.onlyIfUnheld) {
            const holds = session.collectActiveWorkHolds({
              includeScheduledTasks: true,
            });
            if (holds.length > 0) {
              return { closed: false, holds };
            }
          }

          // A Managed session's Runtime worker stops before its log is
          // finished, so nothing it runs outlives the log.
          try {
            await session.getConfig().closeManagedRuntime?.();
          } catch (error) {
            debugLogger.error(
              `Session ${sessionId} Managed Runtime worker shutdown error:`,
              error,
            );
          }
          // Session multi-agent records deferred behind the turn that just
          // settled land now, while the recorder still accepts writes.
          await session.flushDeferredExternalRecords?.();
          if (!opts?.skipTitleReanchor) recorder?.finalize();
          let flushError: unknown;
          try {
            await recorder?.flush();
          } catch (error) {
            flushError = error;
          }
          if (flushError !== undefined && requireFlush) {
            throw flushError;
          }
          const config = session.getConfig();
          config.getBackgroundShellRegistry?.()?.settlePendingExits?.();

          let closeError: unknown;
          try {
            await recorder?.close();
          } catch (error) {
            closeError = error;
          }
          if (opts?.retirement && closeError !== undefined) throw closeError;
          if (recorder?.hasWriteOwnership()) {
            throw closeError ?? new SessionWriterUnavailableError();
          }

          const cleanupErrors: unknown[] = [];
          if (flushError !== undefined) cleanupErrors.push(flushError);
          if (closeError !== undefined) cleanupErrors.push(closeError);
          await this.removeStoredSessionEntry(
            sessionId,
            session,
            cleanupErrors,
            {
              shutdownConfig: opts?.shutdownConfig,
            },
          );
          removedFromStore = true;
          return undefined;
        },
        // The mutation wait shares the conditional close's budget too, or
        // the whole round trip can outlast the daemon's outer wait — the
        // coupling the drain budget exists to keep. The mutation body
        // itself stays untimed, so the guarantee remains approximate. The
        // message reports the shared budget, not the residue.
        conditionalDrainDeadline === undefined
          ? drainTimeoutMs
          : Math.max(1, conditionalDrainDeadline - Date.now()),
        drainTimeoutMs,
      );
      if (blockedByHolds) return blockedByHolds;
    } finally {
      if (!removedFromStore) cancelClose();
    }
    return { closed: true, holds: [] };
  }

  private async discardStoredSessionIfCurrent(
    sessionId: string,
    session: Session,
    opts?: {
      requireFlush?: boolean;
      drainTimeoutMs?: number;
      shutdownConfig?: boolean;
      waitForCloseGate?: boolean;
      skipMemoryFlush?: boolean;
    },
  ): Promise<void> {
    if (this.sessions.get(sessionId) !== session) {
      return;
    }
    await this.closeStoredSession(sessionId, opts);
  }

  /**
   * Bind the one inbox every session this process hosts shares.
   *
   * Not awaited: binding a socket must not delay the first prompt, and a
   * session published before it resolves still registers — the address
   * is patched into every record when it arrives (`publishInboxAddress`).
   */
  private startPeerMessaging(): void {
    if (this.peerMessagingStart) return;
    // A closed inbox stays closed: teardown runs on every exit path, and
    // a session registered after it must not resurrect the socket.
    if (this.peerMessagingClosed) return;
    // Imported statically on purpose. The transport's own imports are all
    // inside this file's existing static closure, so lazy-loading it buys
    // nothing — and a dynamic import of the core barrel turns it into a
    // code-splitting entry, which re-partitions the shared chunks and can
    // land modules the ACP fast path must not load (iconv-lite's tables)
    // in a chunk this file then imports statically.
    this.peerMessagingStart = (async () => {
      try {
        const messaging = await PeerMessaging.start({
          // Every reader answers for the session the message is addressed
          // to: one process can host sessions from several workspaces.
          getApprovalMode: (id) =>
            this.peerAddressedSession(id)?.getConfig().getApprovalMode() ??
            null,
          getPolicySetting: (id) =>
            this.peerAddressedSession(id)?.getSettings().merged.agents
              ?.crossSessionInbound as InboundPolicy | undefined,
          // Nobody watches a hold list for a session a program drives, so
          // a message that would wait for a review is refused instead.
          presentsHolds: false,
          updateSessionRegistryIpcPath: (ipcPath, ipcToken) =>
            this.publishInboxAddress(ipcPath, ipcToken),
          ownsSessionId: (id) => this.peerAddressedSession(id) !== undefined,
          submit: (modelText, displayText, delivery) =>
            !this.peerMessagingClosed &&
            delivery !== undefined &&
            (this.peerAddressedSession(
              delivery.toSessionId,
            )?.enqueuePeerMessage(modelText, displayText, delivery) ??
              false),
        });
        // A bind that could not start is not "started": the next hosted
        // session retries rather than the process staying dark until exit.
        // Except for a platform with no inbox transport. That refusal is
        // decided before any filesystem call and holds for every candidate
        // path, so no later session in this process can succeed; keep the
        // settled null so the attempt, and its log line, happen once.
        if (
          messaging === null &&
          getLastPeerInboxFailure()?.cause !== 'unsupported_platform'
        ) {
          this.peerMessagingStart = null;
        }
        return messaging;
      } catch (error) {
        debugLogger.error(
          '[ACP] cross-session messaging failed to start:',
          error,
        );
        this.peerMessagingStart = null;
        return null;
      }
    })();
  }

  /**
   * The hosted session a cross-session message addressed to `id` is for.
   *
   * The map key froze when the session was published, while the record a
   * sender reads follows the Config's live id — /clear swaps the id under
   * a running session — so either spelling finds it. Only a session that
   * registered counts: one whose settings leave messaging off has no
   * record and is not addressable.
   */
  private peerAddressedSession(id: string | undefined): Session | undefined {
    if (id === undefined) return undefined;
    const wanted = normalizeSessionIdForLookup(id);
    let addressed: Session | undefined;
    for (const [key, session] of this.sessions) {
      if (
        this.registeredSessions.has(key) &&
        (key === wanted ||
          normalizeSessionIdForLookup(session.getConfig().getSessionId()) ===
            wanted)
      ) {
        if (addressed !== undefined) return undefined;
        addressed = session;
      }
    }
    return addressed;
  }

  /** Close the inbox and stop advertising it. Safe to call more than once. */
  closePeerMessaging(): Promise<void> {
    return (this.peerMessagingClose ??= this.finishPeerMessagingClose());
  }

  private expireHostedPeerDeliveries(
    deliveries: readonly PeerQueuedDelivery[],
  ): void {
    if (deliveries.length === 0 || !this.peerMessagingStart) return;
    const expiry = this.peerMessagingStart
      .then((messaging) => messaging?.expireQueued(deliveries))
      .catch((error: unknown) => {
        debugLogger.debug('[ACP] sending peer expiry receipts failed:', error);
      });
    this.pendingPeerExpiries.add(expiry);
    void expiry.then(() => this.pendingPeerExpiries.delete(expiry));
  }

  private async finishPeerMessagingClose(): Promise<void> {
    this.peerMessagingClosed = true;
    const pending = this.peerMessagingStart;
    if (!pending) return;
    // Detach before the first await. An active turn can finish while the
    // socket closes, and nothing we expire should still be runnable.
    const unread = [...this.sessions.values()].flatMap((session) =>
      session.takeQueuedPeerDeliveries(),
    );
    try {
      await (await pending)?.close(unread);
    } catch (error) {
      debugLogger.debug(
        `[ACP] closing cross-session messaging failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.inboxAddress = null;
    await Promise.all(this.pendingPeerExpiries);
  }

  /**
   * Give a newly published session a registry record of its own.
   *
   * Only when that session itself takes part in messaging. A record
   * with no inbox behind it would put a name in every peer's listing
   * that can be addressed and never answered, which is worse than not
   * appearing at all — the interactive UI registers unconditionally
   * because its record also answers "what is running right now", a
   * question nobody asks of a session a daemon is driving.
   */
  private registerHostedSession(
    sessionId: string,
    config: Config,
    settings: LoadedSettings,
  ): void {
    // Each session decides for itself: one process can host sessions from
    // more than one workspace, and a record exists to be addressed, so it
    // is written only when that session takes part. Read off this session's
    // own `config`, never a process-startup one. The suppressions count
    // here exactly as they do in the interactive UI: without them a hosted
    // safe-mode or bare session binds an inbox and publishes its `ipcPath`,
    // advertising itself as reachable from the mode that exists to close
    // that surface — and, having an `ipcPath`, is also allowed to send.
    if (!isCrossSessionMessagingActive(settings.merged, config)) return;
    // Bound by the first session that needs it rather than at startup: an
    // ACP process with no session has nothing to advertise and nobody to
    // receive for, and this is also the first moment the agent exists.
    this.startPeerMessaging();
    if (this.registeredSessions.has(sessionId)) return;
    this.registeredSessions.add(sessionId);
    config.trackSessionRegistration(
      registerSession({
        sessionId,
        cwd: config.getTargetDir(),
        projectRoot: config.storage?.getProjectRoot?.(),
        qwenVersion: config.getCliVersion() ?? null,
        // What spawned this process, as far as it can tell: the daemon
        // marks the children it starts, and anything else running
        // `qwen --acp` is a client driving it directly.
        kind: process.env[QWEN_CODE_SERVE_ENV] === '1' ? 'serve' : 'headless',
        // One record per session rather than one per process: they have
        // separate ids, names and working directories.
        slot: 'own',
      }),
    );
    if (this.inboxAddress) {
      void config.updateSessionRegistryIpcPath(
        this.inboxAddress.ipcPath,
        this.inboxAddress.ipcToken,
      );
    }
  }

  /**
   * Write the inbox address into every hosted session's record.
   *
   * They share one address, so this runs once per bind rather than once
   * per session, and again with `undefined` at close so no record
   * advertises a socket that is gone.
   */
  private async publishInboxAddress(
    ipcPath: string | undefined,
    ipcToken?: string,
  ): Promise<void> {
    this.inboxAddress =
      ipcPath !== undefined && ipcToken !== undefined
        ? { ipcPath, ipcToken }
        : null;
    await Promise.allSettled(
      [...this.sessions.values()].map((session) =>
        session.getConfig().updateSessionRegistryIpcPath(ipcPath, ipcToken),
      ),
    );
  }

  async disposeSessions(): Promise<void> {
    this.idleHibernationManager.dispose();
    this.activeWorkReporter?.dispose();
    this.activeWorkReporter = undefined;
    this.unsubscribeModelRouteHealth?.();
    this.unsubscribeModelRouteHealth = undefined;
    for (const generation of this.generationControllers.values()) {
      generation.controller.abort();
    }
    this.generationControllers.clear();
    abortControllerMaps(
      this.workspaceGenerationControllers,
      this.sessionTitleSuggestionControllers,
    );
    // After the aborts, so a slow inbox drain cannot keep a running turn
    // executing tools after the client is gone; ahead of the record
    // teardown below, because the close's address clear is a patch the
    // records must still be there for (the ordering
    // finishManagedShutdown states).
    await this.closePeerMessaging();
    await Promise.allSettled(
      [...this.sessions.entries()].map(([sessionId, session]) =>
        this.discardStoredSessionIfCurrent(sessionId, session, {
          waitForCloseGate: true,
          // SIGTERM/SIGINT and IDE disconnect both land here: no outer bridge
          // timeout bounds this drain, so the flush must not size it.
          skipMemoryFlush: true,
        }),
      ),
    );
    // Any session whose budgeted close/drain threw before reaching
    // removeStoredSessionEntry is still in `this.sessions`; sweep its live
    // telemetry bucket per session so its delta is not lost on process exit.
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      this.finalizeSessionUsageOnTeardown(sessionId, session);
    }
    // Turn admission can return a peer item to the queue after the inbox's
    // first snapshot. Session disposal detaches those items as well.
    await Promise.all(this.pendingPeerExpiries);
    await Promise.allSettled(
      [...this.pendingConfigCleanup.values()]
        .flatMap((configs) => [...configs])
        .map((config) => this.cleanupUnstoredConfig(config)),
    );
    this.disposeTranscriptReplayConfigs();
    this.workspaceSessionCache.dispose();
  }

  private captureSessionSettingsSnapshot(
    settings: LoadedSettings,
    settingsLoadDir: string,
  ): SessionSettingsSnapshotState {
    return this.workspaceSessionCache.captureSettingsSnapshot(
      settings,
      settingsLoadDir,
      {
        providerReloadRevision: this.modelProviderReloadRevision,
        generatedUiReloadRevision: this.generatedUiReloadRevision,
        hooksReloadRevision: this.hooksReloadRevision,
        modelPreferencesReloadRevision: this.modelPreferencesReloadRevision,
      },
    );
  }

  constructor(
    private config: Config,
    private settings: LoadedSettings,
    private argv: CliArgs,
    private connection: AgentSideConnection,
    private readonly expectedPrivateParentCapability?: string,
    private readonly sessionWriterLeaseEnabledAtStartup = false,
    private readonly managedToolInvocationGuard?: ToolInvocationGuard,
    private readonly externalToolGuardProviderAttached = false,
    private readonly conversationsRuntimeProvenance = false,
    private readonly hostExecutionEngine: SessionExecutionEngine = 'legacy',
    private readonly managedRuntimeEnvironment?: ConfigParameters['managedRuntimeEnvironment'],
    bootstrapEmittedWarnings?: Set<string>,
    private readonly standbyOnlyLightweightBootstrap = false,
    private readonly workspaceSessionCache = new AcpWorkspaceSessionCache(),
    private readonly standbyWatcherLifecycle?: AcpHooksSettingsWatcherLifecycle,
  ) {
    this.workspaceSettings = settings;
    if (bootstrapEmittedWarnings) {
      this.emittedConfigWarnings = bootstrapEmittedWarnings;
    }
    this.idleHibernationManager = new IdleSessionHibernationManager({
      getSessions: () => this.sessions.values(),
    });
    this.idleHibernationManager.start();
    if (expectedPrivateParentCapability !== undefined) {
      const onClosed = () => {
        this.workflowAncestorTrustConnected = false;
      };
      // ACP initializes the connection after its agent factory returns.
      void Promise.resolve()
        .then(() => connection.closed)
        .then(onClosed, onClosed);
    }
    // Pool kill switch via `QWEN_SERVE_NO_MCP_POOL=1` so operators can A/B
    // compare or roll back without rebuilding.
    if (
      process.env['QWEN_SERVE_NO_MCP_POOL'] === '1' ||
      config.getShellExecutionSandbox?.()
    ) {
      this.mcpPool = undefined;
      this.workspaceMcpBudget = undefined;
    } else {
      // Construct the workspace-scoped budget controller when
      // `--mcp-client-budget=N` was set at boot. With the pool active,
      // this controller's accounting REPLACES per-session copies.
      this.workspaceMcpBudget = createWorkspaceMcpBudget((event) => {
        this.broadcastBudgetEvent(event);
      });
      this.mcpPool = new McpTransportPool(this.config, {
        workspaceContext: this.config.getWorkspaceContext(),
        debugMode: this.config.getDebugMode(),
        // sendSdkMcpMessage left undefined: SDK MCP servers always
        // bypass the pool via createUnpooledConnection (per-session
        // routing through ACP control plane). The legacy
        // McpClientManager path retains its own per-session SDK
        // wiring; pool-mode discoverAllMcpToolsViaPool delegates SDK
        // MCP to that bypass.
        pooledTransports: parsePooledTransports(
          process.env['QWEN_SERVE_MCP_POOL_TRANSPORTS'],
        ),
        drainDelayMs: parsePoolDrainMs(
          process.env['QWEN_SERVE_MCP_POOL_DRAIN_MS'],
        ),
        budget: this.workspaceMcpBudget,
      });
    }
  }

  /**
   * Single choke point for pinning the runtime root of an operation to a
   * settings object and a cwd. Every caller in this class goes through here
   * rather than calling `runWithAcpRuntimeOutputDir` directly, so the routing
   * is composed in exactly one place. Which settings to pin with is still the
   * caller's decision at this level: callers that already hold deliberately
   * scoped settings (workspace MCP discovery, live-session scope checks,
   * session creation) pass them in. Per-request session-management handlers
   * (list, delete, rename, transcript page, transcript turn index, settled
   * turn status, and the non-live branch of loadUpdates) must not make that
   * decision themselves — they use `runWithPinnedRuntimeBaseDirForRequest`
   * below. Session load and
   * resume resolve the request's settings at the call site deliberately,
   * under profiler instrumentation, because they adopt those settings for
   * the session afterwards.
   */
  private runWithPinnedRuntimeBaseDir<T>(
    settings: LoadedSettings,
    cwd: string,
    operation: () => T,
  ): T {
    return runWithAcpRuntimeOutputDir(settings, cwd, operation);
  }

  /**
   * Per-request form of `runWithPinnedRuntimeBaseDir` for handlers that act
   * on a caller-supplied cwd. It resolves the settings for THAT cwd itself,
   * so the "which settings pin this operation" decision is made here, once,
   * and a handler cannot reach the pin with the process-wide `this.settings`
   * cache — the bug class fixed in #10095 (three handlers composed the
   * routing by hand and pinned another workspace's runtime root). The
   * operation receives the resolved settings for handlers that also need
   * them inside the pinned scope.
   */
  private runWithPinnedRuntimeBaseDirForRequest<T>(
    cwd: string,
    operation: (settings: LoadedSettings) => T,
  ): T {
    const settings = loadSessionSettings(this.config.getTargetDir(), cwd);
    return this.runWithPinnedRuntimeBaseDir(settings, cwd, () =>
      operation(settings),
    );
  }

  /**
   * Whether an ungated restore replay (qwen/session/loadUpdates) may
   * finalize dangling tool calls. A session with an active turn — a client
   * prompt or an autonomous goal/cron/notification turn — may still owe the
   * trailing call's result, so the replay keeps it pending and lets the
   * live stream deliver it (#9704). Samples the turn state before the
   * transcript read and again at replay time so a turn that starts or
   * settles inside the read window is seen. Not for the live loadSession
   * path: that restore runs under the close gate, which drains active
   * turns, blocks new ones, and reports closing=true — so isTurnIdle()
   * there is structurally false and would keep genuinely abandoned calls
   * pending forever.
   */
  private finalizeDanglingForRestore(
    session: Session | undefined,
    turnIdleBeforeRead: boolean,
  ): boolean {
    const idleAtReplay = session?.isTurnIdle() ?? true;
    const finalize = turnIdleBeforeRead && idleAtReplay;
    // Template literal, not printf-style placeholders: createDebugLogger's
    // formatArgs does no util.format substitution, it space-joins the args.
    debugLogger.debug(
      `[ACP] restore replay finalizeDangling=${finalize} (idleBeforeRead=${turnIdleBeforeRead}, idleAtReplay=${idleAtReplay}) session=${session?.getId() ?? '(non-live)'}`,
    );
    return finalize;
  }

  private async assertLiveSessionScope(
    config: Config,
    settings: LoadedSettings,
    cwd: string,
  ): Promise<void> {
    if (path.resolve(config.storage.getProjectRoot()) !== path.resolve(cwd)) {
      throw RequestError.invalidParams(
        undefined,
        'The live session belongs to another workspace.',
      );
    }
    const requestedRuntimeBaseDir = await this.runWithPinnedRuntimeBaseDir(
      settings,
      cwd,
      () => Storage.getRuntimeBaseDir(),
    );
    if (
      path.resolve(config.getSessionRuntimeBaseDir()) !==
      path.resolve(requestedRuntimeBaseDir)
    ) {
      throw mapSessionWriterRequestError(new SessionWriterUnavailableError());
    }
  }

  /** Expose the pool's workspace-scoped budget controller for snapshot builders. */
  getWorkspaceMcpBudget(): WorkspaceMcpBudget | undefined {
    return this.workspaceMcpBudget;
  }

  /**
   * Fan-out a workspace-scoped MCP budget event to every active
   * session's SSE bus. Each notification is independently
   * fire-and-forget.
   */
  private broadcastBudgetEvent(event: McpBudgetEvent): void {
    // The QwenAgent's `this.connection` is the single ACP channel to
    // the daemon. The daemon's bridge `bridgeClient.extNotification`
    // resolves the per-session SSE bus from the `sessionId` field of
    // each notification — so we send N notifications (one per active
    // session id) over the same connection. Each notification is
    // independently fire-and-forget; a mid-flight ACP disconnect
    // shouldn't sink delivery to siblings.
    //
    // Snapshot the session id list before the async fan-out so a
    // concurrent `killSession` can't corrupt the iterator.
    const sessionIds = Array.from(this.sessions.keys());
    for (const sid of sessionIds) {
      void notifyDaemon(this.connection, CHILD_NOTIFICATIONS.mcpBudgetEvent, {
        v: 1,
        sessionId: sid,
        // Tag workspace-scoped events so SDK reducers can branch.
        scope: 'workspace',
        ...event,
      }).catch((err: unknown) => {
        debugLogger.debug(
          `MCP workspace budget event delivery to session ${sid} failed ` +
            `(kind=${event.kind}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  async initialize(args: InitializeRequest): Promise<InitializeResponse> {
    markAcpStartup('initializeHandlerStart');
    if (this.privateParentState === 'rejected') {
      throw RequestError.invalidParams(
        undefined,
        'Invalid private ACP parent capability',
      );
    }
    if (this.privateParentState === 'uninitialized') {
      const expectedCapability = this.expectedPrivateParentCapability;
      if (expectedCapability === undefined) {
        this.privateParentState = 'untrusted';
      } else {
        const suppliedCapability =
          args._meta?.[PRIVATE_PARENT_CAPABILITY_META_KEY];
        const suppliedBuffer =
          typeof suppliedCapability === 'string'
            ? Buffer.from(suppliedCapability)
            : undefined;
        const expectedBuffer = Buffer.from(expectedCapability);
        if (
          suppliedBuffer !== undefined &&
          suppliedBuffer.length === expectedBuffer.length &&
          timingSafeEqual(suppliedBuffer, expectedBuffer)
        ) {
          this.privateParentState = 'trusted';
        } else {
          this.privateParentState = 'rejected';
          throw RequestError.invalidParams(
            undefined,
            'Invalid private ACP parent capability',
          );
        }
      }
    }
    sandboxGuards.assertBootstrapExecutionSandboxMatchesParent(this.config);
    this.clientCapabilities = args.clientCapabilities;
    const authMethods = pickAuthMethodsForAuthRequired(
      this.config.getCurrentAuthType?.() ?? this.config.getAuthType?.(),
      this.settings.merged.security?.auth?.enforcedType,
      this.clientCapabilities?.auth?.terminal,
    );
    const version = process.env['CLI_VERSION'] || process.version;

    const response: InitializeResponse = {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: 'qwen-code',
        title: 'Qwen Code',
        version,
      },
      authMethods,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          delete: {},
          close: {},
          fork: {},
          list: {},
          resume: {},
        },
        mcpCapabilities: sandboxGuards.getSandboxMcpCapabilities(this.config),
        _meta: {
          imageCapability: IMAGE_CAPABILITY,
          automaticMemory: { optOut: true },
        },
      },
    };
    markAcpStartup('initializeHandlerEnd');
    markAcpStartup('responseBuilt');
    let startupProfile;
    try {
      startupProfile = buildAndFreezeAcpStartupProfile();
    } catch {
      startupProfile = undefined;
    }
    const requestedProfile = args._meta?.[CHANNEL_STARTUP_PROFILE_META_KEY];
    const profileRequested =
      requestedProfile !== null &&
      typeof requestedProfile === 'object' &&
      !Array.isArray(requestedProfile) &&
      (requestedProfile as Record<string, unknown>)['v'] ===
        CHANNEL_STARTUP_PROFILE_VERSION;
    const requestedActiveWork = args._meta?.[ACTIVE_WORK_HEARTBEAT_META_KEY];
    const activeWorkRequested =
      requestedActiveWork !== null &&
      typeof requestedActiveWork === 'object' &&
      !Array.isArray(requestedActiveWork) &&
      (requestedActiveWork as Record<string, unknown>)['v'] ===
        ACTIVE_WORK_HEARTBEAT_VERSION;
    // The daemon proposes a cadence; we answer with the one we will actually
    // use, clamped into the range both sides agree on. The daemon clamps the
    // echo again — neither side trusts the other to pick a sane number, and a
    // flood or a multi-hour interval would each break freshness in its own way.
    const activeWorkIntervalMs = activeWorkRequested
      ? clampActiveWorkIntervalMs(
          (requestedActiveWork as Record<string, unknown>)['intervalMs'],
        )
      : undefined;
    const requestedActiveWorkCategories = activeWorkRequested
      ? (requestedActiveWork as Record<string, unknown>)['categories']
      : undefined;
    const activeWorkCategories = activeWorkRequested
      ? Array.isArray(requestedActiveWorkCategories)
        ? ACTIVE_WORK_HOLD_CATEGORIES.filter((category) =>
            requestedActiveWorkCategories.includes(category),
          )
        : ACTIVE_WORK_LEGACY_HOLD_CATEGORIES
      : undefined;
    const requestedChannelLiveness = args._meta?.[CHANNEL_LIVENESS_META_KEY];
    const channelLivenessRequested =
      requestedChannelLiveness !== null &&
      typeof requestedChannelLiveness === 'object' &&
      !Array.isArray(requestedChannelLiveness) &&
      (requestedChannelLiveness as Record<string, unknown>)['v'] ===
        CHANNEL_LIVENESS_VERSION;
    if (activeWorkIntervalMs !== undefined) {
      this.activeWorkReporter?.dispose();
      this.activeWorkReporter = new ActiveWorkReporter(
        (method, params) => this.connection.extNotification(method, params),
        () => this.sessions.values(),
        activeWorkIntervalMs,
        activeWorkCategories ?? [],
      );
    }
    const routeHealthRequested = isModelRouteHealthRequested(args._meta);
    this.unsubscribeModelRouteHealth?.();
    this.unsubscribeModelRouteHealth = routeHealthRequested
      ? subscribeModelRouteHealth((event) => {
          void notifyDaemon(
            this.connection,
            MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
            event,
          ).catch(() => undefined);
        })
      : undefined;

    const responseMeta: Record<string, unknown> = {
      ...(this.isTrustedManagedParent()
        ? { [PREPARE_SHUTDOWN_EXT_METHOD]: 1 }
        : {}),
      ...(args._meta?.[SESSION_RETIREMENT_RECEIPT_META_KEY] === 1
        ? { [SESSION_RETIREMENT_RECEIPT_META_KEY]: 1 }
        : {}),
      ...(this.managedToolInvocationGuard
        ? {
            [EXTERNAL_TOOL_GUARD_READY_META_KEY]:
              EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          }
        : {}),
      ...(profileRequested && startupProfile
        ? { [CHANNEL_STARTUP_PROFILE_META_KEY]: startupProfile }
        : {}),
      ...(activeWorkIntervalMs !== undefined
        ? {
            [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
              v: ACTIVE_WORK_HEARTBEAT_VERSION,
              intervalMs: activeWorkIntervalMs,
              categories: [...(activeWorkCategories ?? [])],
            },
          }
        : {}),
      ...(channelLivenessRequested
        ? {
            [CHANNEL_LIVENESS_META_KEY]: {
              v: CHANNEL_LIVENESS_VERSION,
            },
          }
        : {}),
    };
    return Object.keys(responseMeta).length > 0
      ? { ...response, _meta: responseMeta }
      : response;
  }

  async authenticate({ methodId }: AuthenticateRequest): Promise<void> {
    const method = z.nativeEnum(AuthType).parse(methodId);
    const enforcedAuthType = this.settings.merged.security?.auth?.enforcedType;
    if (enforcedAuthType && method !== enforcedAuthType) {
      throw RequestError.invalidParams(
        { errorKind: 'auth_type_enforced' },
        'Authentication is restricted by policy.',
      );
    }
    const currentAuthType =
      this.config.getCurrentAuthType?.() ?? this.config.getAuthType?.();
    // The wire resolver throws on a hand-edited invalid `wireApi` anywhere in
    // modelProviders; re-authentication is the repair path, so tolerate the
    // failure instead of rejecting it outright. The fallback must preserve
    // the wire the session is actually on — falling back to the requested
    // method could re-authenticate onto a wire that holds no models.
    let authType = method;
    if (method === AuthType.USE_OPENAI) {
      const seeded =
        !enforcedAuthType && currentAuthType === AuthType.USE_OPENAI_RESPONSES
          ? currentAuthType
          : method;
      try {
        authType = resolveModelSelectionAuthType(
          seeded,
          this.config.getModel(),
          this.settings.merged.modelProviders,
          this.settings.merged.providerProtocol,
          this.config.getCurrentModelRegistryBaseUrl?.(),
        );
      } catch {
        authType = seeded;
      }
    }
    if (enforcedAuthType && authType !== enforcedAuthType) {
      throw RequestError.invalidParams(
        { errorKind: 'auth_type_enforced' },
        'Authentication is restricted by policy.',
      );
    }

    let authUri: string | undefined;
    const authUriHandler = (deviceAuth: DeviceAuthorizationData) => {
      authUri = deviceAuth.verification_uri_complete;
      void this.connection.extNotification('authenticate/update', {
        _meta: { authUri },
      });
    };

    if (method === AuthType.QWEN_OAUTH) {
      // A failed reset would let the cached account satisfy the new login.
      try {
        await clearCachedCredentialFile({ throwOnError: true });
      } catch {
        throw RequestError.internalError(
          undefined,
          'Could not clear the previous Qwen OAuth login. Please try again.',
        );
      }
      qwenOAuth2Events.once(QwenOAuth2Event.AuthUri, authUriHandler);
    } else {
      await clearCachedCredentialFile();
    }

    try {
      await this.refreshAuthWithPersistedReasoning(
        this.config,
        this.settings,
        authType,
        method === AuthType.QWEN_OAUTH ? 'qwen-oauth-login' : undefined,
      );
      this.settings.setValue(
        SettingScope.User,
        'security.auth.selectedType',
        !enforcedAuthType &&
          method === AuthType.USE_OPENAI &&
          this.settings.forScope(SettingScope.User).settings.security?.auth
            ?.selectedType === AuthType.USE_OPENAI_RESPONSES
          ? AuthType.USE_OPENAI_RESPONSES
          : method,
      );
    } finally {
      if (method === AuthType.QWEN_OAUTH) {
        qwenOAuth2Events.off(QwenOAuth2Event.AuthUri, authUriHandler);
      }
    }
  }

  private hasHostedSessionId(sessionId: string): boolean {
    return (
      this.sessions.has(sessionId) ||
      [...this.sessions.values()].some(
        (session) =>
          normalizeSessionIdForLookup(session.getConfig().getSessionId()) ===
          sessionId,
      )
    );
  }

  private assertHostedSessionIdAvailable(sessionId: string): void {
    if (this.hasHostedSessionId(sessionId)) {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `Session ${sessionId} is already active.`,
        { errorKind: 'session_id_conflict', sessionId },
      );
    }
  }

  private reserveStartingSessionId(sessionId: string): () => void {
    if (
      this.hasHostedSessionId(sessionId) ||
      this.startingSessionIds.has(sessionId)
    ) {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `Session ${sessionId} is already active or starting.`,
        { errorKind: 'session_id_conflict', sessionId },
      );
    }
    this.startingSessionIds.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.startingSessionIds.delete(sessionId);
    };
  }

  private createSessionInitializationDeadline(raw: unknown):
    | {
        signal: AbortSignal;
        dispose: () => void;
      }
    | undefined {
    if (raw === undefined || !this.isTrustedManagedParent()) return undefined;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
      throw RequestError.invalidParams(
        { errorKind: 'invalid_session_initialization_deadline' },
        `\`_meta["${SESSION_INITIALIZATION_DEADLINE_META_KEY}"]\` must be a positive safe integer`,
      );
    }

    const remainingMs = raw - Date.now();
    if (remainingMs > 2_147_483_647) {
      throw RequestError.invalidParams(
        { errorKind: 'invalid_session_initialization_deadline' },
        `\`_meta["${SESSION_INITIALIZATION_DEADLINE_META_KEY}"]\` exceeds the supported timer range`,
      );
    }

    const controller = new AbortController();
    const timeoutError = new RequestError(
      ACP_ERROR_CODES.INTERNAL_ERROR,
      'Session initialization deadline exceeded',
      { errorKind: SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND },
    );
    let timer: NodeJS.Timeout | undefined;
    if (remainingMs <= 0) {
      controller.abort(timeoutError);
    } else {
      timer = setTimeout(() => controller.abort(timeoutError), remainingMs);
      timer.unref();
    }
    return {
      signal: controller.signal,
      dispose: () => {
        if (timer) clearTimeout(timer);
      },
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const { cwd, mcpServers } = params;
    const parsedAutoMem = parseAcpAutomaticMemoryRequest(
      params as Record<string, unknown>,
      params._meta as Record<string, unknown> | undefined,
    );
    if (!parsedAutoMem.ok) {
      throw RequestError.invalidParams(
        parsedAutoMem.data,
        parsedAutoMem.message,
      );
    }
    const automaticMemory = parsedAutoMem.value;
    const parsedSessionId = parseCallerSuppliedSessionId(
      params._meta?.[REQUESTED_SESSION_ID_META_KEY],
    );
    if (parsedSessionId.kind === 'invalid') {
      throw new RequestError(
        ACP_ERROR_CODES.INVALID_PARAMS,
        `\`_meta["${REQUESTED_SESSION_ID_META_KEY}"]\` must be an RFC UUID v1-v5`,
        { errorKind: 'invalid_session_id', httpStatus: 400 },
      );
    }
    const requestedSessionId =
      parsedSessionId.kind === 'valid' ? parsedSessionId.sessionId : undefined;
    const executionEngine = requestedExecutionEngine(
      params._meta,
      requestedSessionId,
      this.hostExecutionEngine,
    );
    const releaseStartingSessionId = requestedSessionId
      ? this.reserveStartingSessionId(requestedSessionId)
      : undefined;
    let initializationDeadline:
      | { signal: AbortSignal; dispose: () => void }
      | undefined;
    try {
      initializationDeadline = this.createSessionInitializationDeadline(
        params._meta?.[SESSION_INITIALIZATION_DEADLINE_META_KEY],
      );
      initializationDeadline?.signal.throwIfAborted();
      const sessionSource = getSessionSource(params);
      if (
        sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
        !this.isTrustedManagedParent()
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`agent` is reserved for daemon-owned workspace agent creation',
        );
      }
      if (
        sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
        !this.isTrustedManagedParent()
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`agent-host` is reserved for daemon-owned host creation',
        );
      }
      const provisionalStandalone = isReservedStandaloneSessionSourceType(
        sessionSource?.sourceType,
      );
      if (
        sessionSource &&
        isReservedStandaloneSessionSourceType(sessionSource.sourceType) &&
        (sessionSource.daemonOwnedStandaloneCreation !== true ||
          !this.isTrustedManagedParent())
      ) {
        throw RequestError.invalidParams(
          undefined,
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      const parentContext = extractDaemonTraceContext(params);
      return await withDaemonSpan(
        'qwen-code.daemon.session_start',
        { 'qwen-code.daemon.operation': 'acp_session_new' },
        async (span) => {
          const profiler = createAcpSessionStartProfiler(span);
          try {
            // Per-request settings: session handlers run concurrently, and
            // `this.settings` is only a "latest loaded" cache for agent-level
            // readers. Threading the instance explicitly keeps a slow session
            // creation from picking up whichever workspace loaded last — Session
            // persists model changes through this instance, so a mix-up writes to
            // another workspace's settings.json.
            const settings = profiler.timeSync('settings_load', () =>
              loadSessionSettings(this.config.getTargetDir(), cwd),
            );
            const settingsSnapshot = this.captureSessionSettingsSnapshot(
              settings,
              cwd,
            );
            const startupModel =
              params._meta?.[SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY];
            const allowSubscriptionStartupFallback =
              this.canUseSubscriptionStartupFallback(
                executionEngine,
                sessionSource,
              );
            const startupSubscriptionModel =
              typeof startupModel === 'string' &&
              this.isTrustedManagedParent() &&
              settings.isTrusted &&
              allowSubscriptionStartupFallback
                ? startupModel
                : undefined;
            const enforcedAuth = settings.merged.security?.auth?.enforcedType;
            if (
              startupSubscriptionModel &&
              enforcedAuth &&
              enforcedAuth !== AuthType.QWEN_SUBSCRIPTION
            ) {
              throw RequestError.invalidParams(
                { errorKind: 'auth_type_enforced' },
                'Authentication is restricted by policy.',
              );
            }
            this.adoptRequestSettings(settings, cwd);
            const { initialWorkingDir, initializeOptions } =
              await initialCwd.resolveNewSessionCwdOptions(
                params,
                settings,
                this.isTrustedManagedParent(),
                executionEngine,
                sessionSource?.sourceType,
                initializationDeadline?.signal,
              );
            const configProviderRevision =
              settingsSnapshot.providerReloadRevision;
            const config = await profiler.time('config_setup', () =>
              this.newSessionConfig(
                cwd,
                mcpServers,
                settings,
                sessionSource,
                requestedSessionId,
                undefined,
                initializeOptions,
                undefined,
                undefined,
                executionEngine,
                startupSubscriptionModel,
                initialWorkingDir,
                automaticMemory,
                settingsSnapshot,
              ),
            );
            let session: Session;
            try {
              initializationDeadline?.signal.throwIfAborted();
              if (!provisionalStandalone) {
                await profiler.time('auth', () =>
                  this.ensureAuthenticated(
                    config,
                    settings,
                    !startupSubscriptionModel &&
                      allowSubscriptionStartupFallback,
                  ),
                );
                initializationDeadline?.signal.throwIfAborted();
                profiler.timeSync('file_system_setup', () =>
                  this.setupFileSystem(config),
                );
              }
              session = await profiler.time('session_register', () =>
                this.createAndStoreSession(config, settings, undefined, {
                  deferWorkspaceActivation: provisionalStandalone,
                  ...(initializationDeadline
                    ? { signal: initializationDeadline.signal }
                    : {}),
                  configProviderRevision,
                  settingsSnapshot,
                }),
              );
            } catch (error) {
              return this.cleanupAfterRequestFailure(error, async () => {
                if (
                  this.sessions
                    .get(normalizeSessionIdForLookup(config.getSessionId()))
                    ?.getConfig() !== config
                ) {
                  await this.cleanupUnstoredConfig(config);
                }
              });
            }
            profiler.setSessionId(session.getId());
            return profiler.timeSync('response_build', () =>
              withExecutionEngineReceipt<NewSessionResponse>(
                {
                  sessionId: session.getId(),
                  ...initialCwd.responseMeta(config, initialWorkingDir),
                  models: this.buildAvailableModels(config),
                  modes: this.buildModesData(config),
                  configOptions: this.buildConfigOptions(
                    config,
                    session.getDefaultReasoningConfig(),
                  ),
                },
                executionEngine,
              ),
            );
          } finally {
            profiler.finish();
          }
        },
        parentContext ? { parentContext } : {},
      );
    } finally {
      initializationDeadline?.dispose();
      releaseStartingSessionId?.();
    }
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const executionEngine = requestedExecutionEngine(
      params._meta,
      sessionId,
      this.hostExecutionEngine,
    );
    const parentContext = extractDaemonTraceContext(params);
    return withExecutionEngineReceipt(
      await withDaemonSpan(
        'qwen-code.daemon.session_restore',
        {
          'qwen-code.daemon.operation': 'acp_session_load',
          'qwen-code.daemon.session_restore.action': 'load',
          'session.id': sessionId,
        },
        async (span) => {
          const profiler = createSessionRestoreDiagnosticProfiler(span, 'load');
          try {
            return await this.loadSessionWithProfiler(
              params,
              sessionId,
              profiler,
              executionEngine,
            );
          } finally {
            profiler.finish();
          }
        },
        parentContext ? { parentContext } : {},
      ),
      executionEngine,
    );
  }

  private async loadSessionWithProfiler(
    params: LoadSessionRequest,
    initialSessionId: string,
    profiler: AcpSessionRestoreProfiler,
    executionEngine: SessionExecutionEngine | undefined,
  ): Promise<LoadSessionResponse> {
    let sessionId = initialSessionId;
    const sessionSource = getSessionSource(params);
    if (
      sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent` is reserved for daemon-owned workspace agent restore',
      );
    }
    if (
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent-host` is reserved for daemon-owned host restore',
      );
    }
    const provisionalStandalone = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    if (
      provisionalStandalone &&
      (sessionSource?.daemonOwnedStandaloneCreation !== true ||
        !this.isTrustedManagedParent())
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    const restoreOptions = loadRestoreOptions(params);
    // The daemon already knows it will decline the re-hang (no attached
    // client, fork restore): emit no hint and don't skip finalizing the
    // trailing ask_user_question during replay, so skip and re-hang stay
    // in lockstep.
    const suppressRestoreAskUserQuestion =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY
      ] === true;
    const suppressWorktreeContextRestore =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY
      ] === true;
    const deferAutomaticWorkUntilCwdRestore = this.deferAutomaticWorkForRestore(
      params._meta,
    );
    const withRestoreHint = <
      T extends { _meta?: Record<string, unknown> | null },
    >(
      session: Session | undefined,
      response: T,
    ): T =>
      this.withSessionRestoreMeta(
        session,
        response,
        suppressRestoreAskUserQuestion,
      );
    const liveSession = this.sessions.get(sessionId);
    if (liveSession) {
      const liveConfig = liveSession.getConfig();
      const settings = profiler.timeSync('settings_load', () =>
        loadSessionSettingsForRestore(this.config.getTargetDir(), params.cwd),
      );
      return profiler.time('live_restore', async () => {
        await this.assertLiveSessionScope(liveConfig, settings, params.cwd);
        return this.withLiveSessionRestore(
          sessionId,
          liveSession,
          restoreOptions,
          async (config, projection) => {
            const response = profiler.timeSync(
              'response_build',
              () =>
                ({
                  modes: this.buildModesData(config),
                  models: this.buildAvailableModels(config),
                  configOptions: this.buildConfigOptions(
                    config,
                    liveSession.getDefaultReasoningConfig(),
                  ),
                  ...(projection?.artifactSnapshot
                    ? { artifactSnapshot: projection.artifactSnapshot }
                    : {}),
                }) as LoadSessionResponse,
            );
            const replayPage = projection?.replay;
            if (!replayPage || replayPage.records.length === 0) {
              const loadResponse = withRestoreHint(liveSession, response);
              assertLoadResponseFitsFrame(sessionId, loadResponse);
              return loadResponse;
            }

            const bulkReplay = isBulkLoadReplayRequest(params);
            const maxReplayBytes =
              restoreOptions.replay.kind === 'recent'
                ? LOAD_REPLAY_MAX_BYTES
                : UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES;
            const replay = await profiler.time('history_replay', () =>
              collectHistoryReplayUpdates({
                sessionId,
                config,
                records: replayPage.records,
                gaps: replayPage.gaps,
                cumulativeUsage: createReplayCumulativeUsage(),
                replayState: replayPage.replay,
                goalBootstrap: replayGoalBootstrap(projection),
                suppressRestoreAskUserQuestion,
                ...(replayPage.branchPointsByAssistantUuid
                  ? {
                      branchPointsByAssistantUuid:
                        replayPage.branchPointsByAssistantUuid,
                    }
                  : {}),
                // The restore gate already drained active turns and blocks
                // new ones (and a drain timeout rejects before replay), so
                // a trailing unmatched call here is genuinely abandoned —
                // finalize it. The turn-activity guard cannot be sampled
                // under the gate: isTurnIdle() is structurally false while
                // the close gate is held (#9704).
                finalizeDangling: true,
                ...(bulkReplay
                  ? {
                      limits: {
                        maxBytes: maxReplayBytes,
                        maxUpdates: LOAD_REPLAY_MAX_UPDATES,
                      },
                    }
                  : {}),
                logger: debugLogger,
              }),
            );
            addDaemonRequestAttribute(
              'qwen-code.daemon.session_restore.partial_replay',
              replay.replayError !== undefined,
            );
            // A cold load publishes the recovered Goal after the replay; a
            // live session's Goal is already published, so the only thing
            // to append is the card that supersedes a running legacy card
            // the page ended on. Nothing, for any transcript this build
            // wrote. A partial replay gets nothing either: the page did not
            // end where the transcript does. The card is presentation, so
            // failing to render it is logged, never a failed load. Rendered
            // once the page is delivered, so it reads the Goal as it stands
            // then, not as it stood before the replay's awaits.
            const renderGoalUpdates = (): SessionUpdate[] => {
              if (replay.replayError !== undefined) return [];
              try {
                return liveSession.renderLegacyGoalSupersession(
                  replayPage.records,
                );
              } catch (error) {
                debugLogger.debug(
                  `Failed to render the legacy Goal supersession: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
                return [];
              }
            };
            if (!bulkReplay) {
              try {
                for (const update of replay.updates) {
                  await liveSession.sendUpdate(update);
                }
              } finally {
                // Replayed plan updates re-stamp the revision via sendUpdate;
                // drop it so a replayed snapshot cannot bind a later approval
                // (same rule Session.replayHistory applies to cold loads),
                // even if delivery fails part-way. The bulk path keeps a live
                // binding on purpose: it hands the updates to the client
                // instead of replaying them through this session.
                liveSession.clearActiveTodoPlanRevision();
              }
              if (replay.replayError !== undefined) {
                throw RequestError.internalError(undefined, replay.replayError);
              }
              for (const update of renderGoalUpdates()) {
                try {
                  await liveSession.sendUpdate(update);
                } catch (error) {
                  debugLogger.debug(
                    `Failed to send the legacy Goal supersession: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
              // Paginated live loads already streamed their replay updates;
              // this response carries only bounded modes/models/configOptions
              // plus the statically capped artifactSnapshot, so it cannot
              // exceed the frame ceiling and must not throw after streaming.
              return withRestoreHint(liveSession, response);
            }

            // Every bulk load replay travels in a single NDJSON response frame
            // that the bridge validates against LOAD_REPLAY_MAX_UPDATES and
            // DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes, so enforce envelope limits
            // even when the caller omitted `historyPageSize`.
            const envelope: BridgeLoadReplayEnvelope = {
              v: LOAD_REPLAY_VERSION,
              updates: replay.updates,
              ...(replayPage.anchorRecordId
                ? { anchorRecordId: replayPage.anchorRecordId }
                : {}),
              ...(replay.replayError !== undefined
                ? {
                    partial: true,
                    replayError: replay.replayError,
                  }
                : {}),
              ...(replayPage.hasMore ? { hasMore: true } : {}),
            };
            degradeReplayEnvelopeAppHtml(envelope, maxReplayBytes);
            validateLoadReplayEnvelope(sessionId, envelope, maxReplayBytes);
            // The card is presentation: a full page simply goes without it.
            appendReplayUpdatesWithinLimits(
              sessionId,
              envelope,
              renderGoalUpdates(),
              maxReplayBytes,
            );
            const stagedReplay = await buildLoadReplayMetaWithStaging(
              envelope,
              resolveTrustedSameHostStaging(
                this.isTrustedManagedParent(),
                this.clientCapabilities?._meta,
              ),
              debugLogger,
            );
            const loadResponse = withRestoreHint(liveSession, {
              ...response,
              _meta: stagedReplay.meta,
            });
            try {
              assertLoadResponseFitsFrame(sessionId, loadResponse);
            } catch (error) {
              await cleanupStagedReplayFile(stagedReplay.stagedFilePath);
              throw error;
            }
            return loadResponse;
          },
        );
      });
    }
    const releaseStartingSessionId = this.reserveStartingSessionId(sessionId);
    try {
      // Load per-request settings only after reserving a non-live id. The check
      // must resolve `advanced.runtimeOutputDir` from this request's cwd.
      const settings = profiler.timeSync('settings_load', () =>
        loadSessionSettingsForRestore(this.config.getTargetDir(), params.cwd),
      );
      const settingsSnapshot = this.captureSessionSettingsSnapshot(
        settings,
        params.cwd,
      );
      const persistedSessionId = await profiler.time('existence_check', () =>
        this.runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
          const worktreeRoot = settings?.merged?.worktree?.root;
          const sessionService =
            worktreeRoot !== undefined
              ? new SessionService(params.cwd, { worktreeRoot })
              : new SessionService(params.cwd);
          const resolved = await resolvePersistedSessionIdForRestoreCached(
            sessionService,
            sessionId,
          );
          if (resolved) {
            await assertSessionHasNoActiveHarnessTranscript(
              sessionService,
              resolved,
            );
          }
          return resolved;
        }),
      );
      if (!persistedSessionId) {
        profiler.fail('existence_check');
        throw RequestError.resourceNotFound(`session:${sessionId}`);
      }
      sessionId = persistedSessionId;
      profiler.setSessionId(sessionId);
      const initialWorkingDir = await initialCwd.resolveRestoreCwd(
        params,
        settings,
        this.isTrustedManagedParent(),
        executionEngine,
        sessionSource?.sourceType,
      );
      // Adopt into the "latest loaded" cache only once the session is
      // confirmed — a failed probe for a stale id must not repoint
      // agent-level readers at this request's workspace.
      this.adoptRequestSettings(settings, params.cwd);

      const configProviderRevision = settingsSnapshot.providerReloadRevision;
      const config = await profiler.time('config_setup', () =>
        this.newSessionConfig(
          params.cwd,
          // `LoadSessionRequest.mcpServers` is required in today's ACP
          // schema, but mirror `resumeSession` and tolerate a
          // future loosening — `newSessionConfig` iterates the list, so
          // a `null`/`undefined` would otherwise throw `TypeError`.
          params.mcpServers ?? [],
          settings,
          sessionSource,
          sessionId,
          true,
          // Restore token counts only after the model route is authenticated.
          { skipLlmInitialization: true },
          undefined,
          restoreOptions,
          executionEngine,
          undefined,
          initialWorkingDir,
          undefined,
          settingsSnapshot,
        ),
      );
      if (suppressRestoreAskUserQuestion) {
        config.suppressRestorableAskUserQuestionPreservation();
      }
      const projection = config.consumeSessionRestoreProjection?.();
      const allowSubscriptionStartupFallback =
        this.canUseSubscriptionStartupFallback(executionEngine, sessionSource);
      const restoreModel = () =>
        profiler.time('restore_session_model', () =>
          this.restoreSessionModel(
            config,
            settings,
            projection,
            () =>
              profiler.time('auth', () =>
                this.ensureAuthenticated(
                  config,
                  settings,
                  allowSubscriptionStartupFallback,
                ),
              ),
            allowSubscriptionStartupFallback,
          ),
        );
      const fileDerivedApprovalMode = config.getApprovalMode();
      profiler.timeSync('restore_approval_mode', () =>
        applyRestoredSessionApprovalMode(config, projection),
      );
      const suppressRecoveredGoalPresentation =
        projection?.runtime.goalRecoverySourceUuid !== undefined &&
        projection.runtime.goalRecoverySourceUuid !==
          projection.replay?.goalRecoverySourceUuid;
      const bulkReplay = isBulkLoadReplayRequest(params);
      let replayEnvelope: BridgeLoadReplayEnvelope | undefined;
      let replayMeta: Record<string, unknown> | undefined;
      let stagedReplayFilePath: string | undefined;
      const replayUsage = createReplayCumulativeUsage();
      let recoveredGoalPublicationKey: string | undefined;
      let suppressedRecoveredGoalId: string | undefined;
      let streamGoalUpdates: SessionUpdate[] = [];
      let interruptedShellLiveNotices: InterruptedShellNotice[] = [];
      let response: LoadSessionResponse | undefined;
      const buildResponse = () =>
        profiler.timeSync('response_build', () => {
          const base = {
            modes: this.buildModesData(config),
            models: this.buildAvailableModels(config),
            configOptions: this.buildConfigOptions(
              config,
              getDefaultReasoningConfig(config, settings),
            ),
            ...(projection?.runtime.artifactSnapshot
              ? { artifactSnapshot: projection.runtime.artifactSnapshot }
              : {}),
            ...(replayMeta || projection?.promptReconciliation
              ? {
                  _meta: {
                    ...replayMeta,
                    ...(projection?.promptReconciliation
                      ? {
                          [SESSION_PROMPT_RECONCILIATION_META_KEY]:
                            projection.promptReconciliation,
                        }
                      : {}),
                  },
                }
              : {}),
          } as LoadSessionResponse;
          const result = initialCwd.withMeta(base, config, initialWorkingDir);
          assertLoadResponseFitsFrame(sessionId, result);
          return result;
        });
      try {
        if (!provisionalStandalone) {
          await restoreModel();
          profiler.timeSync('file_system_setup', () =>
            this.setupFileSystem(config),
          );
        }
        await profiler.time('session_register', () =>
          this.createAndStoreSession(config, settings, undefined, {
            deferWorkspaceActivation: provisionalStandalone,
            deferAutomaticWorkUntilCwdRestore:
              deferAutomaticWorkUntilCwdRestore && !initialWorkingDir,
            configProviderRevision,
            settingsSnapshot,
            fileDerivedApprovalMode,
            ...(provisionalStandalone
              ? { beforeDeferredWorkspaceActivation: restoreModel }
              : {}),
            enableLiveScreenContext: isCompatibleLiveSessionSource(
              sessionSource ?? {},
            ),
            replayHistory: false,
            prepareBeforeSessionCreate: async () => {
              const maxReplayBytes =
                restoreOptions.replay.kind === 'recent'
                  ? LOAD_REPLAY_MAX_BYTES
                  : UNPAGED_BULK_LOAD_REPLAY_MAX_BYTES;
              if (bulkReplay && projection?.replay) {
                const replay = await profiler.time('history_replay', () =>
                  collectHistoryReplayUpdates({
                    sessionId,
                    config,
                    records: projection.replay!.records,
                    gaps: projection.replay!.gaps,
                    cumulativeUsage: replayUsage,
                    replayState: projection.replay!.replay,
                    goalBootstrap: replayGoalBootstrap(projection),
                    suppressRestoreAskUserQuestion,
                    ...(projection.replay!.branchPointsByAssistantUuid
                      ? {
                          branchPointsByAssistantUuid:
                            projection.replay!.branchPointsByAssistantUuid,
                        }
                      : {}),
                    limits: {
                      maxBytes: maxReplayBytes,
                      maxUpdates: LOAD_REPLAY_MAX_UPDATES,
                    },
                    logger: debugLogger,
                  }),
                );
                addDaemonRequestAttribute(
                  'qwen-code.daemon.session_restore.partial_replay',
                  replay.replayError !== undefined,
                );
                replayEnvelope = {
                  v: LOAD_REPLAY_VERSION,
                  updates: replay.updates,
                  ...(projection.replay.anchorRecordId
                    ? { anchorRecordId: projection.replay.anchorRecordId }
                    : {}),
                  ...(replay.replayError !== undefined
                    ? {
                        partial: true,
                        replayError: replay.replayError,
                      }
                    : {}),
                  ...(projection.replay.hasMore ? { hasMore: true } : {}),
                };
                degradeReplayEnvelopeAppHtml(replayEnvelope, maxReplayBytes);
                validateLoadReplayEnvelope(
                  sessionId,
                  replayEnvelope,
                  maxReplayBytes,
                );
              }
              const goalBootstrap = replayGoalBootstrap(projection);
              const rendered = await renderPreparedGoalUpdate(
                () => config.getGoalRuntimePrepared(),
                {
                  ...(projection?.replay?.records
                    ? { replayedRecords: projection.replay.records }
                    : {}),
                  ...(suppressRecoveredGoalPresentation
                    ? { hideRuntimeGoal: true }
                    : {}),
                  ...(goalBootstrap ? { bootstrap: goalBootstrap } : {}),
                  ...(replayEnvelope?.partial ? { partialReplay: true } : {}),
                },
              ).catch((error) => {
                if (suppressRecoveredGoalPresentation) throw error;
                debugLogger.debug(
                  `Failed to render recovered Goal state: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
                return {
                  publicationKey: undefined,
                  suppressedGoalId: undefined,
                  updates: [],
                };
              });
              recoveredGoalPublicationKey = rendered.publicationKey;
              suppressedRecoveredGoalId = rendered.suppressedGoalId;
              if (!bulkReplay) {
                streamGoalUpdates = rendered.updates;
                return;
              }
              if (rendered.updates.length > 0) {
                replayEnvelope ??= {
                  v: LOAD_REPLAY_VERSION,
                  updates: [],
                };
                const appended = appendReplayUpdatesWithinLimits(
                  sessionId,
                  replayEnvelope,
                  rendered.updates,
                  maxReplayBytes,
                );
                // What a full page cannot carry is the recovered Goal
                // state, which the client must still get: it is sent as
                // live updates once the session is up, as a streamed load
                // sends it. The publication key is primed either way, so
                // the subscription does not publish the same state twice.
                if (!appended) streamGoalUpdates = rendered.updates;
              }
              const recoveredShells = await appendRecoveredShellsToReplay(
                config,
                sessionId,
                replayEnvelope,
                maxReplayBytes,
                shouldHideInheritedHistory(params),
                this.shouldDeferRecoveredShellReports(provisionalStandalone),
              );
              replayEnvelope = recoveredShells.replayEnvelope;
              interruptedShellLiveNotices = recoveredShells.liveNotices;
              if (replayEnvelope) {
                const staged = await buildLoadReplayMetaWithStaging(
                  replayEnvelope,
                  resolveTrustedSameHostStaging(
                    this.isTrustedManagedParent(),
                    this.clientCapabilities?._meta,
                  ),
                  debugLogger,
                );
                replayMeta = staged.meta;
                stagedReplayFilePath = staged.stagedFilePath;
              }
            },
            beforeSessionPublish: () => {
              response = buildResponse();
            },
            primeSession: (createdSession) => {
              profiler.timeSync('runtime_initialize', () => {
                if (!projection) return;
                createdSession.primeTurnState(
                  projection.runtime.initialTurn,
                  projection.runtime.backgroundNotificationTaskIds,
                );
                copyCumulativeUsage(
                  createdSession.cumulativeUsage,
                  replayUsage,
                );
                createdSession.primeRecoveredGoalPublication(
                  recoveredGoalPublicationKey,
                  suppressedRecoveredGoalId,
                );
              });
            },
            beforeStartPostReplayServices: async (createdSession) => {
              if (!bulkReplay && projection?.replay) {
                await profiler.time('history_replay', async () => {
                  const goalBootstrap = replayGoalBootstrap(projection);
                  const initialGoalState = replayInitialGoalState(projection);
                  const hasGoalReplayState =
                    goalBootstrap !== undefined ||
                    initialGoalState.initialGoalState !== undefined ||
                    initialGoalState.initialGoalCause !== undefined;
                  if (hasGoalReplayState) {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                      {
                        ...(goalBootstrap ? { goalBootstrap } : {}),
                        ...initialGoalState,
                        ...(suppressRestoreAskUserQuestion
                          ? { skipFinalizeCallIds: undefined }
                          : {}),
                      },
                    );
                  } else if (suppressRestoreAskUserQuestion) {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                      { skipFinalizeCallIds: undefined },
                    );
                  } else {
                    await createdSession.replayHistory(
                      projection.replay!.records,
                      projection.replay!.gaps,
                    );
                  }
                });
              }
              try {
                for (const update of streamGoalUpdates) {
                  await createdSession.sendUpdate(update);
                }
              } catch (error) {
                debugLogger.debug(
                  `Failed to publish recovered Goal state: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
              await profiler.time('post_replay_services', async () => {
                if (!provisionalStandalone && !suppressWorktreeContextRestore) {
                  await this.#restoreWorktreeOnResume(config, createdSession);
                }
                await restoreBackgroundAgentsOnResume(
                  config,
                  createdSession,
                  bulkReplay
                    ? { liveNotices: interruptedShellLiveNotices }
                    : undefined,
                  {
                    deferReported: this.shouldDeferRecoveredShellReports(
                      provisionalStandalone,
                    ),
                  },
                );
              });
            },
          }),
        );
      } catch (error) {
        return this.cleanupAfterRequestFailure(
          error,
          async () => {
            await cleanupStagedReplayFile(stagedReplayFilePath);
            if (
              this.sessions
                .get(normalizeSessionIdForLookup(config.getSessionId()))
                ?.getConfig() !== config
            ) {
              await this.cleanupUnstoredConfig(config);
            }
          },
          sessionId,
        );
      }
      return withRestoreHint(
        this.sessions.get(normalizeSessionIdForLookup(sessionId)),
        response!,
      );
    } finally {
      releaseStartingSessionId();
    }
  }

  async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const executionEngine = requestedExecutionEngine(
      params._meta,
      sessionId,
      this.hostExecutionEngine,
    );
    const parentContext = extractDaemonTraceContext(params);
    return withExecutionEngineReceipt(
      await withDaemonSpan(
        'qwen-code.daemon.session_restore',
        {
          'qwen-code.daemon.operation': 'acp_session_resume',
          'qwen-code.daemon.session_restore.action': 'resume',
          'session.id': sessionId,
        },
        async (span) => {
          const profiler = createSessionRestoreDiagnosticProfiler(
            span,
            'resume',
          );
          try {
            return await this.resumeSessionWithProfiler(
              params,
              sessionId,
              profiler,
              executionEngine,
            );
          } finally {
            profiler.finish();
          }
        },
        parentContext ? { parentContext } : {},
      ),
      executionEngine,
    );
  }

  private async resumeSessionWithProfiler(
    params: ResumeSessionRequest,
    initialSessionId: string,
    profiler: AcpSessionRestoreProfiler,
    executionEngine: SessionExecutionEngine | undefined,
  ): Promise<ResumeSessionResponse> {
    let sessionId = initialSessionId;
    const sessionSource = getSessionSource(params);
    if (
      sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent` is reserved for daemon-owned workspace agent restore',
      );
    }
    if (
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
      !this.isTrustedManagedParent()
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`agent-host` is reserved for daemon-owned host restore',
      );
    }
    const provisionalStandalone = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    if (
      provisionalStandalone &&
      (sessionSource?.daemonOwnedStandaloneCreation !== true ||
        !this.isTrustedManagedParent())
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    // Same daemon-decline suppression as loadSessionWithProfiler: no hint,
    // and the replay finalize-skip stays aligned with the re-hang decision.
    const suppressRestoreAskUserQuestion =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY
      ] === true;
    const suppressWorktreeContextRestore =
      (params._meta as Record<string, unknown> | null | undefined)?.[
        DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY
      ] === true;
    const deferAutomaticWorkUntilCwdRestore = this.deferAutomaticWorkForRestore(
      params._meta,
    );
    const withRestoreHint = <
      T extends { _meta?: Record<string, unknown> | null },
    >(
      session: Session | undefined,
      response: T,
    ): T =>
      this.withSessionRestoreMeta(
        session,
        response,
        suppressRestoreAskUserQuestion,
      );
    const liveSession = this.sessions.get(sessionId);
    if (liveSession) {
      const liveConfig = liveSession.getConfig();
      const settings = profiler.timeSync('settings_load', () =>
        loadSessionSettingsForRestore(this.config.getTargetDir(), params.cwd),
      );
      return profiler.time('live_restore', async () => {
        await this.assertLiveSessionScope(liveConfig, settings, params.cwd);
        return this.withLiveSessionRestore(
          sessionId,
          liveSession,
          RESUME_RESTORE_OPTIONS,
          async (config, projection) =>
            withRestoreHint(
              liveSession,
              profiler.timeSync(
                'response_build',
                () =>
                  ({
                    modes: this.buildModesData(config),
                    models: this.buildAvailableModels(config),
                    configOptions: this.buildConfigOptions(
                      config,
                      liveSession.getDefaultReasoningConfig(),
                    ),
                    ...(projection?.artifactSnapshot
                      ? { artifactSnapshot: projection.artifactSnapshot }
                      : {}),
                  }) as ResumeSessionResponse,
              ),
            ),
        );
      });
    }
    const releaseStartingSessionId = this.reserveStartingSessionId(sessionId);
    try {
      // Same per-request settings discipline as `loadSession`.
      const settings = profiler.timeSync('settings_load', () =>
        loadSessionSettingsForRestore(this.config.getTargetDir(), params.cwd),
      );
      const settingsSnapshot = this.captureSessionSettingsSnapshot(
        settings,
        params.cwd,
      );
      const persistedSessionId = await profiler.time('existence_check', () =>
        this.runWithPinnedRuntimeBaseDir(settings, params.cwd, async () => {
          const worktreeRoot = settings?.merged?.worktree?.root;
          const sessionService =
            worktreeRoot !== undefined
              ? new SessionService(params.cwd, { worktreeRoot })
              : new SessionService(params.cwd);
          const resolved = await resolvePersistedSessionIdForRestoreCached(
            sessionService,
            sessionId,
          );
          if (resolved) {
            await assertSessionHasNoActiveHarnessTranscript(
              sessionService,
              resolved,
            );
          }
          return resolved;
        }),
      );
      if (!persistedSessionId) {
        profiler.fail('existence_check');
        throw RequestError.resourceNotFound(`session:${sessionId}`);
      }
      sessionId = persistedSessionId;
      profiler.setSessionId(sessionId);
      const initialWorkingDir = await initialCwd.resolveRestoreCwd(
        params,
        settings,
        this.isTrustedManagedParent(),
        executionEngine,
        sessionSource?.sourceType,
      );
      this.adoptRequestSettings(settings, params.cwd);

      const configProviderRevision = settingsSnapshot.providerReloadRevision;
      const config = await profiler.time('config_setup', () =>
        this.newSessionConfig(
          params.cwd,
          params.mcpServers ?? [],
          settings,
          sessionSource,
          sessionId,
          true,
          // Restore token counts only after the model route is authenticated.
          { skipLlmInitialization: true },
          undefined,
          RESUME_RESTORE_OPTIONS,
          executionEngine,
          undefined,
          initialWorkingDir,
          undefined,
          settingsSnapshot,
        ),
      );
      if (suppressRestoreAskUserQuestion) {
        config.suppressRestorableAskUserQuestionPreservation();
      }
      const projection = config.consumeSessionRestoreProjection?.();
      const allowSubscriptionStartupFallback =
        this.canUseSubscriptionStartupFallback(executionEngine, sessionSource);
      const restoreModel = () =>
        profiler.time('restore_session_model', () =>
          this.restoreSessionModel(
            config,
            settings,
            projection,
            () =>
              profiler.time('auth', () =>
                this.ensureAuthenticated(
                  config,
                  settings,
                  allowSubscriptionStartupFallback,
                ),
              ),
            allowSubscriptionStartupFallback,
          ),
        );
      const fileDerivedApprovalMode = config.getApprovalMode();
      profiler.timeSync('restore_approval_mode', () =>
        applyRestoredSessionApprovalMode(config, projection),
      );
      let response: ResumeSessionResponse | undefined;
      try {
        if (!provisionalStandalone) {
          await restoreModel();
          profiler.timeSync('file_system_setup', () =>
            this.setupFileSystem(config),
          );
        }
        await profiler.time('session_register', () =>
          this.createAndStoreSession(config, settings, undefined, {
            deferWorkspaceActivation: provisionalStandalone,
            deferAutomaticWorkUntilCwdRestore:
              deferAutomaticWorkUntilCwdRestore && !initialWorkingDir,
            configProviderRevision,
            settingsSnapshot,
            fileDerivedApprovalMode,
            ...(provisionalStandalone
              ? { beforeDeferredWorkspaceActivation: restoreModel }
              : {}),
            enableLiveScreenContext: isCompatibleLiveSessionSource(
              sessionSource ?? {},
            ),
            replayHistory: false,
            beforeSessionPublish: () => {
              response = profiler.timeSync('response_build', () => ({
                modes: this.buildModesData(config),
                models: this.buildAvailableModels(config),
                configOptions: this.buildConfigOptions(
                  config,
                  getDefaultReasoningConfig(config, settings),
                ),
                ...(projection?.runtime.artifactSnapshot
                  ? { artifactSnapshot: projection.runtime.artifactSnapshot }
                  : {}),
              })) as ResumeSessionResponse;
            },
            primeSession: (createdSession) => {
              profiler.timeSync('runtime_initialize', () => {
                if (!projection) return;
                createdSession.primeTurnState(
                  projection.runtime.initialTurn,
                  projection.runtime.backgroundNotificationTaskIds,
                );
              });
            },
            beforeStartPostReplayServices: async (createdSession) => {
              await profiler.time('post_replay_services', async () => {
                if (!provisionalStandalone && !suppressWorktreeContextRestore) {
                  await this.#restoreWorktreeOnResume(config, createdSession);
                }
                await restoreBackgroundAgentsOnResume(
                  config,
                  createdSession,
                  undefined,
                  {
                    deferReported: this.shouldDeferRecoveredShellReports(
                      provisionalStandalone,
                    ),
                  },
                );
              });
            },
          }),
        );
      } catch (error) {
        return this.cleanupAfterRequestFailure(
          error,
          async () => {
            if (
              this.sessions
                .get(normalizeSessionIdForLookup(config.getSessionId()))
                ?.getConfig() !== config
            ) {
              await this.cleanupUnstoredConfig(config);
            }
          },
          sessionId,
        );
      }

      return withRestoreHint(
        this.sessions.get(normalizeSessionIdForLookup(sessionId)),
        initialCwd.withMeta(response!, config, initialWorkingDir),
      );
    } finally {
      releaseStartingSessionId();
    }
  }

  /**
   * Shared worktree restore for both ACP entry points (`loadSession` and
   * `resumeSession`). Best-effort: failures don't block session
   * load — worktree context is a hint to the model, not a correctness
   * requirement.
   */
  async #restoreWorktreeOnResume(
    config: Config,
    session: Session,
  ): Promise<void> {
    if (config.getShellExecutionSandbox?.()) return;
    try {
      const sessionPath = config
        .getSessionService()
        .getWorktreeSessionPath(config.getSessionId());
      const worktreeRoot = config.getWorktreeRoot?.();
      const onWarn = (error: unknown) => {
        debugLogger.warn(`ACP worktree restore warning: ${error}`);
        if (
          error instanceof Error &&
          error.name === 'WorktreeRestoreRefusedError'
        ) {
          process.stderr.write(`⚠ ${error.message}\n`);
        }
      };
      const restored =
        worktreeRoot !== undefined
          ? await restoreWorktreeContext(
              sessionPath,
              onWarn,
              config.getSessionId(),
              worktreeRoot,
            )
          : await restoreWorktreeContext(
              sessionPath,
              onWarn,
              config.getSessionId(),
            );
      if (restored.contextMessage) {
        session.pendingWorktreeNotice = restored.contextMessage;
      }
    } catch (error) {
      debugLogger.warn(`ACP worktree restore failed: ${error}`);
    }
  }

  async unstable_deleteSession(
    params: DeleteSessionRequest,
  ): Promise<DeleteSessionResponse> {
    return deleteSession(
      {
        config: this.config,
        findLiveSession: (sessionId) => this.sessions.get(sessionId),
        closeLiveSession: (sessionId) =>
          this.closeStoredSession(sessionId, { cancelReason: 'user' }),
        runForRequest: (cwd, operation) =>
          this.runWithPinnedRuntimeBaseDirForRequest(cwd, operation),
        resolvePersistedSessionId: resolvePersistedSessionIdForRestore,
      },
      params,
    );
  }

  async closeSession(
    params: CloseSessionRequest,
  ): Promise<CloseSessionResponse> {
    if (
      typeof params.sessionId !== 'string' ||
      params.sessionId.trim().length === 0
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    await sessionIdContext.run(sessionId, () =>
      this.closeStoredSession(sessionId, { cancelReason: 'user' }),
    );
    return {};
  }

  async unstable_forkSession(
    params: ForkSessionRequest,
  ): Promise<ForkSessionResponse> {
    return forkSession(
      {
        hostExecutionEngine: this.hostExecutionEngine,
        requestedExecutionEngine,
        resolvePersistedSessionIdForRestore,
        daemonWorkspaceRoot: () => this.config.getTargetDir(),
        getLiveSession: (sessionId) => this.sessions.get(sessionId),
        assertLiveSessionScope: (config, settings, cwd) =>
          this.assertLiveSessionScope(config, settings, cwd),
        runExclusiveHistoryMutation: (sessionId, operation) =>
          this.runExclusiveHistoryMutation(sessionId, operation),
        runWithPinnedRuntimeBaseDir: (settings, cwd, operation) =>
          this.runWithPinnedRuntimeBaseDir(settings, cwd, operation),
        resumeSession: (request) => this.resumeSession(request),
      },
      params,
    );
  }

  async listSessions(
    params: ListSessionsRequest,
  ): Promise<ListSessionsResponse> {
    const cwd = params.cwd || process.cwd();
    const numericCursor = parseAcpSessionListCursor(params.cursor);

    // The ACP spec's ListSessionsRequest doesn't include a page-size field,
    // so the SDK's zod validator strips any top-level `size` the client sends
    // before it reaches this handler. Carry page size through `_meta.size`
    // (same pattern filesystem.ts uses for `_meta.bom` / `_meta.encoding`).
    const size = normalizeAcpSessionListSize(params._meta?.['size']);

    // Per-request settings: `this.settings` is a "latest loaded" cache, so in
    // a multi-workspace daemon it may hold another workspace's
    // advanced.runtimeOutputDir and this listing would scan the wrong runtime
    // root (returning an empty/foreign list for this cwd).
    const result = await this.runWithPinnedRuntimeBaseDirForRequest(
      cwd,
      (requestSettings) => {
        const worktreeRoot = requestSettings?.merged?.worktree?.root;
        const sessionService =
          worktreeRoot !== undefined
            ? new SessionService(cwd, { worktreeRoot })
            : new SessionService(cwd);
        return sessionService.listSessions({
          cursor: numericCursor,
          size,
          excludeSourceTypes: [
            AGENT_HOST_SESSION_SOURCE_TYPE,
            AGENT_SESSION_SOURCE_TYPE,
          ],
        });
      },
    );

    const sessions: SessionInfo[] = result.items.map((item) => ({
      _meta: {
        createdAt: item.startTime,
        startTime: item.startTime,
        preview: item.prompt,
        ...(item.gitBranch ? { gitBranch: item.gitBranch } : {}),
        ...(item.titleSource ? { titleSource: item.titleSource } : {}),
      },
      cwd: item.cwd,
      sessionId: item.sessionId,
      title: item.customTitle || item.prompt || '(session)',
      updatedAt: new Date(item.mtime).toISOString(),
    }));

    return {
      sessions,
      nextCursor:
        result.nextCursor != null ? String(result.nextCursor) : undefined,
    };
  }

  async setSessionMode(
    params: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse | void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    return this.runInSessionContext(session, () =>
      session.setMode({ ...params, sessionId }),
    );
  }

  async unstable_setSessionModel(
    params: SetSessionModelRequest,
  ): Promise<SetSessionModelResponse | void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    const persistDefault =
      params._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] === true;
    return await this.runInSessionContext(session, () =>
      session.setModel({ ...params, sessionId }, { persistDefault }),
    );
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const { configId, value } = params;
    if (typeof value !== 'string') {
      throw RequestError.invalidParams(undefined, 'Expected a select option');
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }

    return this.runInSessionContext(session, async () => {
      switch (configId) {
        case 'mode': {
          await this.setSessionMode({
            sessionId,
            modeId: value,
          });
          break;
        }
        case 'model': {
          await session.setModel(
            {
              sessionId,
              modelId: value,
            },
            { persistDefault: false },
          );
          break;
        }
        case 'workflow_mode': {
          if (value !== 'on' && value !== 'off') {
            throw RequestError.invalidParams(
              undefined,
              'Workflow mode must be on or off',
            );
          }
          if (
            params._meta?.[PERSIST_REASONING_SELECTION_META_KEY] !==
              undefined ||
            params._meta?.[PERSIST_MODEL_REASONING_PREFERENCE_META_KEY] !==
              undefined ||
            params._meta?.[SEED_REASONING_DEFAULT_META_KEY] !== undefined
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Workflow mode always persists to the session',
            );
          }
          if (!session.getConfig().isWorkflowModeSupported()) {
            throw RequestError.invalidParams(
              undefined,
              'Session Workflow mode is unsupported',
            );
          }
          await session.assertCanStartTurn();
          if (this.sessions.get(sessionId) !== session) {
            throw RequestError.invalidParams(undefined, 'Session changed');
          }
          await session.getConfig().setWorkflowMode(value === 'on');
          await session.assertCanStartTurn();
          if (this.sessions.get(sessionId) !== session) {
            throw RequestError.invalidParams(undefined, 'Session changed');
          }
          break;
        }
        case 'reasoning_effort': {
          const reasoningPersistenceMeta = params._meta as
            | Record<string, unknown>
            | undefined;
          const persistSelectionMeta =
            reasoningPersistenceMeta?.[PERSIST_REASONING_SELECTION_META_KEY];
          const seedDefaultMeta =
            reasoningPersistenceMeta?.[SEED_REASONING_DEFAULT_META_KEY];
          const persistModelPreferenceMeta =
            reasoningPersistenceMeta?.[
              PERSIST_MODEL_REASONING_PREFERENCE_META_KEY
            ];
          const truePersistenceFlags = [
            persistSelectionMeta === true,
            seedDefaultMeta === true,
            persistModelPreferenceMeta === true,
          ].filter(Boolean).length;
          if (
            (persistSelectionMeta !== undefined &&
              typeof persistSelectionMeta !== 'boolean') ||
            (seedDefaultMeta !== undefined &&
              typeof seedDefaultMeta !== 'boolean') ||
            (persistModelPreferenceMeta !== undefined &&
              typeof persistModelPreferenceMeta !== 'boolean') ||
            truePersistenceFlags > 1 ||
            (seedDefaultMeta === true && persistSelectionMeta !== undefined) ||
            (persistModelPreferenceMeta === true &&
              (persistSelectionMeta !== undefined ||
                seedDefaultMeta !== undefined))
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Reasoning persistence flags must be mutually exclusive booleans',
            );
          }
          const config = session.getConfig();
          const generation = config.getContentGeneratorConfig();
          const defaultReasoning = session.getDefaultReasoningConfig();
          const option = this.buildConfigOptions(config, defaultReasoning).find(
            (candidate) => candidate.id === 'reasoning_effort',
          );
          const modelReasoning = this.getModelReasoningConfiguration(config);
          const { selected, raw, fixed } = validateReasoningSelection(
            value,
            option,
            modelReasoning,
            generation,
            resolveReasoningForModel(config, generation),
          );
          const tierSelected =
            selected !== REASONING_EFFORT_NONE &&
            selected !== REASONING_EFFORT_DEFAULT;
          const reasoningSettings = session.getSettings?.();
          const systemReasoningEnabled = isSystemReasoningPolicyEnabled(
            config,
            reasoningSettings,
          );
          const effectiveDefaultReasoning =
            systemReasoningEnabled && defaultReasoning === false
              ? {}
              : defaultReasoning;
          if (
            selected !== REASONING_EFFORT_NONE &&
            isSystemReasoningPolicyDisabled(config, reasoningSettings)
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Reasoning effort cannot be applied while thinking is disabled',
            );
          }
          if (
            selected === REASONING_EFFORT_NONE &&
            isSystemReasoningPolicyEnabled(config, reasoningSettings)
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Reasoning effort cannot be disabled while system policy keeps thinking enabled',
            );
          }
          if (
            selected !== REASONING_EFFORT_NONE &&
            generation.reasoning === false &&
            !modelReasoning &&
            tierSelected &&
            !isReasoningOffBySavedPreference(
              config,
              reasoningSettings,
              defaultReasoning,
            )
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Reasoning effort cannot be applied while thinking is disabled',
            );
          }
          const previous = {
            reasoning: generation.reasoning,
            extra_body: generation.extra_body,
            samplingParams: generation.samplingParams,
          };
          const rebuildable = config
            .getModelsConfig?.()
            ?.getGenerationConfig?.();
          const previousRebuildableReasoning = rebuildable?.reasoning;
          const previousReasoningSources = [
            config.getContentGeneratorConfigSources?.(),
            config.getModelsConfig?.()?.getGenerationConfigSources?.(),
          ].map((sources) => [sources, sources?.['reasoning']] as const);
          try {
            if (
              (raw === undefined || (!fixed && tierSelected)) &&
              modelReasoning &&
              !modelReasoning.toggleOnly
            ) {
              clearReasoningRequestOverrides(generation, config);
            }
            // Restore the nested input on the wire, but persist the requested tier.
            applyReasoningSelection(
              config,
              fixed && tierSelected ? REASONING_EFFORT_DEFAULT : selected,
              effectiveDefaultReasoning,
              { toggleOnly: modelReasoning?.toggleOnly === true },
            );
            if (!modelReasoning && selected !== REASONING_EFFORT_NONE) {
              const keepExplicitEnabledDefault =
                selected === REASONING_EFFORT_DEFAULT &&
                systemReasoningEnabled &&
                defaultReasoning === false;
              if (!keepExplicitEnabledDefault) {
                config.setReasoningEffort?.(
                  selected === REASONING_EFFORT_DEFAULT
                    ? effectiveDefaultReasoning
                      ? effectiveDefaultReasoning.effort
                      : undefined
                    : selected,
                );
              }
            }
            const configOptions = this.buildConfigOptions(
              config,
              effectiveDefaultReasoning,
            );
            const confirmedOption = configOptions.find(
              (candidate) => candidate.id === 'reasoning_effort',
            );
            const confirmedValue = confirmedOption?.currentValue;
            const confirmedReasoningMeta =
              confirmedOption?._meta?.[META_KEYS.reasoning];
            const canEnableReasoning = !(
              confirmedReasoningMeta &&
              typeof confirmedReasoningMeta === 'object' &&
              'canEnable' in confirmedReasoningMeta &&
              confirmedReasoningMeta.canEnable === false
            );
            const confirmed =
              selected === REASONING_EFFORT_DEFAULT
                ? modelReasoning?.toggleOnly === true && canEnableReasoning
                  ? confirmedValue === REASONING_EFFORT_DEFAULT
                  : confirmedValue !== undefined
                : confirmedValue === selected;
            const hasDisablingRequestOverride =
              hasEffectiveDisablingRequestOverride(generation, {
                modelReasoning,
                mandatory:
                  generation.thinkingMandatory === true ||
                  modelReasoning?.canDisable === false,
              });
            if (
              !confirmed ||
              (systemReasoningEnabled &&
                (confirmedValue === REASONING_EFFORT_NONE ||
                  hasDisablingRequestOverride)) ||
              (tierSelected &&
                getGptReasoningOverrideState(generation, modelReasoning, config)
                  ?.blocksTierChange)
            ) {
              throw RequestError.invalidParams(
                undefined,
                modelReasoning
                  ? `Reasoning selection was not applied: ${selected}`
                  : 'Reasoning effort cannot be applied while thinking is disabled',
              );
            }
            const { persisted, _meta } =
              await commitSessionReasoningPersistence({
                session,
                selected,
                meta: params._meta as Record<string, unknown> | undefined,
                tierSelected,
                transition: buildReasoningEffortTransition(
                  option?.currentValue,
                  confirmedValue,
                ),
              });
            if (persisted && config.usesWorkspaceModelPreferences?.()) {
              this.reloadWorkspaceModelPreferences(sessionId);
            }
            return {
              configOptions,
              ...(_meta ? { _meta } : {}),
            };
          } catch (error) {
            Object.assign(generation, previous);
            if (rebuildable)
              rebuildable.reasoning = previousRebuildableReasoning;
            for (const [sources, previousSource] of previousReasoningSources) {
              if (!sources) continue;
              if (previousSource) sources['reasoning'] = previousSource;
              else delete sources['reasoning'];
            }
            throw error;
          }
        }
        default:
          throw RequestError.invalidParams(
            undefined,
            `Unsupported configId: ${configId}`,
          );
      }

      return {
        configOptions: this.buildConfigOptions(
          session.getConfig(),
          session.getDefaultReasoningConfig(),
        ),
      };
    });
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    return this.runPrompt(params);
  }

  private async runPrompt(
    params: PromptRequest,
    restricted?: toolCeiling.RestrictedTurnCapture,
  ): Promise<PromptResponse> {
    if (this.workspaceChangeInFlight > 0) {
      throw new RequestError(
        -32000,
        'A workspace change is being applied; retry the prompt.',
        { errorKind: 'workspace_change_in_progress' },
      );
    }
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    toolCeiling.validateToolCeiling(params);
    const sanitizedParams = { ...params, sessionId };
    const meta =
      params._meta && typeof params._meta === 'object'
        ? { ...params._meta }
        : {};
    const suppliedContext = meta[INVOCATION_CONTEXT_META_KEY];
    const skillLeaseKey =
      this.privateParentState === 'trusted' &&
      typeof meta[TURN_SKILL_LEASE_META_KEY] === 'string'
        ? (meta[TURN_SKILL_LEASE_META_KEY] as string)
        : undefined;
    delete meta[TURN_SKILL_LEASE_META_KEY];
    const suppliedModelPrompt = meta[DAEMON_MODEL_PROMPT_META_KEY];
    const suppliedApprovalMode = meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
    const suppliedModeBeforeStart =
      meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
    const suppliedPromptDisplayText = meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
    const submittedPrompt =
      this.privateParentState === 'trusted'
        ? meta[DAEMON_SUBMITTED_PROMPT_META_KEY]
        : meta[SUBMITTED_PROMPT_META_KEY];
    const userPrompt = meta[DAEMON_USER_PROMPT_META_KEY];
    const promptSource = meta[DAEMON_PROMPT_SOURCE_META_KEY];
    const suppliedChannelAttendance = meta[CHANNEL_ATTENDANCE_META_KEY];
    const suppliedChannelPrompt = meta[CHANNEL_PROMPT_META_KEY];
    const suppliedChannelOutputMode = meta[CHANNEL_OUTPUT_MODE_META_KEY];
    const suppliedChannelWorkflowOrigin =
      meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
    const suppliedGoalProposalApproval = meta[META_KEYS.goalProposalApproval];
    if (!this.isTrustedManagedParent()) delete meta[META_KEYS.asyncQuestions];
    const suppliedChannelDelivery = meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
    delete meta[INVOCATION_CONTEXT_META_KEY];
    delete meta[DAEMON_MODEL_PROMPT_META_KEY];
    const effectiveTurnModelOverride = extractTrustedTurnModelOverride(
      this.privateParentState,
      meta,
      restricted?.modelOverride,
    );
    delete meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
    delete meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
    delete meta[PRIVATE_PARENT_CAPABILITY_META_KEY];
    delete meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
    delete meta[SUBMITTED_PROMPT_META_KEY];
    delete meta[DAEMON_SUBMITTED_PROMPT_META_KEY];
    delete meta[DAEMON_USER_PROMPT_META_KEY];
    delete meta[DAEMON_PROMPT_SOURCE_META_KEY];
    if (this.privateParentState === 'trusted' && userPrompt === false) {
      meta[DAEMON_USER_PROMPT_META_KEY] = false;
    }
    if (this.privateParentState === 'trusted' && promptSource !== undefined) {
      meta[DAEMON_PROMPT_SOURCE_META_KEY] = promptSource;
    }
    if (typeof submittedPrompt === 'string' && suppliedChannelPrompt !== true) {
      meta[DAEMON_SUBMITTED_PROMPT_META_KEY] = submittedPrompt;
    }
    delete meta[CHANNEL_ATTENDANCE_META_KEY];
    delete meta[CHANNEL_PROMPT_META_KEY];
    delete meta[CHANNEL_OUTPUT_MODE_META_KEY];
    delete meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
    delete meta[META_KEYS.goalProposalApproval];
    if (
      this.privateParentState === 'trusted' &&
      suppliedGoalProposalApproval === true
    ) {
      meta[META_KEYS.goalProposalApproval] = true;
    }
    delete meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
    // The user-facing display projection is caller-controlled metadata; honor
    // it only for trusted parents (the daemon bridge re-injects the trusted
    // channel-worker value here). A plain delete would drop that re-injection.
    if (
      this.privateParentState === 'trusted' &&
      typeof suppliedPromptDisplayText === 'string'
    ) {
      meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY] = suppliedPromptDisplayText;
    }
    // Channel classification is trusted-parent metadata: only the channel
    // bridges and the daemon bridge hold the private parent capability. An
    // untrusted caller must not be able to mark its own prompt as a channel
    // turn — that opts the turn out of loop-detected rejection and the
    // repeated-failure guard.
    if (
      this.privateParentState === 'trusted' &&
      suppliedChannelPrompt === true
    ) {
      meta[CHANNEL_PROMPT_META_KEY] = true;
      const attendance = readChannelAttendance(suppliedChannelAttendance);
      if (attendance) meta[CHANNEL_ATTENDANCE_META_KEY] = attendance;
      if (suppliedChannelOutputMode === 'per_task') {
        meta[CHANNEL_OUTPUT_MODE_META_KEY] = suppliedChannelOutputMode;
      }
      if (suppliedChannelWorkflowOrigin !== undefined) {
        meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY] = suppliedChannelWorkflowOrigin;
      }
    }
    // Channel delivery is a daemon-managed side effect (the prompt route
    // injects it from the trusted context); an untrusted direct-ACP caller
    // must not self-schedule its own response delivery through the key.
    if (
      this.privateParentState === 'trusted' &&
      suppliedChannelDelivery !== undefined
    ) {
      meta[DAEMON_CHANNEL_DELIVERY_META_KEY] = suppliedChannelDelivery;
    }
    if (
      this.privateParentState === 'trusted' &&
      suppliedApprovalMode !== undefined
    ) {
      const expectedMode = APPROVAL_MODES.find(
        (mode) => mode === suppliedApprovalMode,
      );
      if (expectedMode === undefined) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid trusted ACP approval mode',
        );
      }
      meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY] = expectedMode;
    }
    if (
      this.privateParentState === 'trusted' &&
      suppliedModeBeforeStart !== undefined
    ) {
      const modeBeforeStart = APPROVAL_MODES.find(
        (mode) => mode === suppliedModeBeforeStart,
      );
      if (modeBeforeStart === undefined || suppliedApprovalMode === undefined) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid trusted ACP approval mode before turn start',
        );
      }
      meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY] = modeBeforeStart;
    }
    if (Object.keys(meta).length > 0) {
      sanitizedParams._meta = meta;
    } else {
      delete sanitizedParams._meta;
    }

    const invocationContext =
      this.privateParentState === 'trusted' && suppliedContext !== undefined
        ? parseInvocationContext(suppliedContext)
        : undefined;
    if (
      this.privateParentState === 'trusted' &&
      suppliedContext !== undefined &&
      invocationContext === undefined
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid trusted ACP invocation context',
      );
    }
    const modelPrompt =
      this.privateParentState === 'trusted' &&
      suppliedModelPrompt !== undefined &&
      isValidTrustedModelPrompt(suppliedModelPrompt)
        ? suppliedModelPrompt
        : undefined;
    if (
      this.privateParentState === 'trusted' &&
      suppliedModelPrompt !== undefined &&
      modelPrompt === undefined
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid trusted ACP model prompt',
      );
    }
    let settleCall = () => {};
    const call: ActivePromptCall = {
      controller: new AbortController(),
      settled: new Promise<void>((resolve) => {
        settleCall = resolve;
      }),
    };
    let calls = this.activePromptCalls.get(sessionId);
    if (!calls) {
      calls = new Set();
      this.activePromptCalls.set(sessionId, calls);
    }
    calls.add(call);
    const runWithOverride = <T>(fn: () => Promise<T>): Promise<T> =>
      runWithOptionalTurnModelOverride(
        effectiveTurnModelOverride,
        session,
        {
          buildConfigOptions: (cfg, def) => this.buildConfigOptions(cfg, def),
          getModelReasoningConfiguration: (cfg) =>
            this.getModelReasoningConfiguration(cfg),
          resolveReasoningForModel,
        },
        fn,
      );
    try {
      if (restricted) {
        return await runWithOverride(() =>
          session.prompt(
            sanitizedParams,
            undefined,
            call.controller.signal,
            undefined,
            undefined,
            restricted,
          ),
        );
      }
      const execute = () =>
        runWithOverride(() =>
          session.prompt(
            sanitizedParams,
            invocationContext,
            call.controller.signal,
            modelPrompt,
          ),
        );
      if (!skillLeaseKey) return await execute();
      const lease = this.turnSkillLeases.claim(sessionId, skillLeaseKey);
      try {
        return await runWithTurnExtensionLease(lease, execute);
      } finally {
        this.turnSkillLeases.settle(
          sessionId,
          skillLeaseKey,
          () =>
            !hasTurnResourceWork(lease) &&
            session.collectActiveWorkHolds(true).length === 0,
        );
      }
    } finally {
      calls.delete(call);
      if (calls.size === 0) {
        this.activePromptCalls.delete(sessionId);
      }
      settleCall();
      // Order a fresh snapshot ahead of this response on the same stream. The
      // daemon drops its own pending-prompt count the instant the response
      // lands, so any hold this prompt left behind — a background agent it
      // started, a background shell, or a terminal notification — has to
      // already be on the wire or the daemon sees an idle Session for as long
      // as the next report takes.
      await this.activeWorkReporter?.flush();
      this.standbyWatcherLifecycle?.onFirstTurnSettled();
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const sessionId = normalizeSessionIdForLookup(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    await this.runInSessionContext(session, async () => {
      const abortReason = getPromptCancelAbortReason(params._meta);
      try {
        await session.cancelPendingPrompt(abortReason, true);
      } catch (error) {
        if (!isNotCurrentlyGeneratingCancelError(error)) {
          throw error;
        }
      }
      // Prompt calls still waiting at Session admission are tracked in
      // activePromptCalls but have no session pendingPrompt yet, so
      // cancelPendingPrompt cannot see them. Abort their controllers too, or a
      // cancelled prompt would run in full once admission frees.
      for (const call of this.activePromptCalls.get(sessionId) ?? []) {
        session.cancelPromptAdmission(call.controller, abortReason);
      }
    });
  }

  private loadPermissionSettings(cwd: string): LoadedSettings {
    return this.adoptRequestSettings(loadRequestSettings(cwd), cwd);
  }

  /**
   * Publish a freshly loaded `LoadedSettings` into the process-wide
   * `this.settings` cache only when it was loaded for the daemon's own
   * workspace. `this.settings` is the "latest loaded" cache read by the
   * daemon-global control handlers (`workspaceReload`,
   * `workspaceModelProvidersReload`, `qwen/settings/getPath`, workspace
   * status): a session-scoped load for a foreign workspace (worktree) must
   * stay request-local, or that workspace's settings, approval mode, MCP
   * servers, hooks and permission rules would bleed into every other live
   * session. The load still returns the caller's instance either way.
   */
  private adoptRequestSettings(
    settings: LoadedSettings,
    settingsCwd: string,
  ): LoadedSettings {
    if (isSameWorkspaceRoot(this.config.getTargetDir(), settingsCwd)) {
      this.settings = settings;
    }
    return settings;
  }

  private reloadWorkspaceModelPreferences(excludeSessionId?: string): {
    sessionsRefreshed: string[];
    sessionsSkipped: string[];
  } {
    this.modelPreferencesReloadRevision += 1;
    const sessionsRefreshed: string[] = [];
    const sessionsSkipped: string[] = [];
    const workspaceModels = new Map<
      string,
      LoadedSettings['merged']['model']
    >();
    for (const [id, session] of this.sessions) {
      if (id === excludeSessionId) continue;
      const config = session.getConfig();
      if (!config.usesWorkspaceModelPreferences?.()) continue;
      const workspace = sessionWorkspaceRoot(config);
      try {
        if (!workspaceModels.has(workspace)) {
          workspaceModels.set(
            workspace,
            loadRequestSettings(workspace).merged.model,
          );
        }
        if (
          session.reloadWorkspaceModelPreferences(
            workspaceModels.get(workspace),
          )
        ) {
          sessionsRefreshed.push(id);
        } else {
          sessionsSkipped.push(id);
        }
      } catch (error) {
        debugLogger.warn(
          `Model preferences reload failed for session ${id}: ${error}`,
        );
        sessionsSkipped.push(id);
      }
    }
    return { sessionsRefreshed, sessionsSkipped };
  }

  private readGeneratedUiSetting(config: Config): boolean {
    return isGeneratedUiSettingEnabled(
      this.readGeneratedUiSettingValue(
        sessionWorkspaceRoot(config),
        config.isTrustedFolder(),
      ),
    );
  }

  private readGeneratedUiSettingValue(
    workspaceRoot: string,
    workspaceTrusted: boolean,
  ): unknown {
    const { merged } = readSettingsSnapshot(workspaceRoot, {
      environment: process.env,
      workspaceTrusted,
    });
    return merged.experimental?.generatedUi;
  }

  /**
   * Applies each live session's `experimental.generatedUi` from the settings
   * of its own workspace, busy sessions included: the bundled tool refuses
   * calls once the status is disabled, so a running turn cannot show a card.
   * A session whose status changes gets fresh tool declarations, skills and
   * an MCP change notice.
   */
  private async reloadGeneratedUiSetting() {
    this.generatedUiReloadRevision++;
    let restartRequired = false;
    for (const config of this.initializingConfigs) {
      try {
        if (
          config.needsGeneratedUiRestart?.() &&
          this.readGeneratedUiSetting(config)
        ) {
          restartRequired = true;
          break;
        }
      } catch {
        restartRequired = true;
        break;
      }
    }
    const sessions = [...this.sessions.entries()];
    const results = await Promise.allSettled(
      sessions.map(async ([id, session]) => {
        const config = session.getConfig();
        // Read and apply in one step, so overlapping reloads leave each
        // session with the value the last one read.
        const enabled = this.readGeneratedUiSetting(config);
        const pending = this.generatedUiReloads.get(session);
        if (pending?.enabled === enabled) return pending.completion;

        const completion = (async () => {
          const result = await config.applyGeneratedUiSetting(enabled);
          if (result.changed) {
            try {
              await config.getLlmClient?.()?.setTools?.();
              await session.refreshSkillsFromSettings({
                reloadSettings: false,
              });
            } finally {
              // The status changed even if a refresh failed.
              await notifyDaemon(
                this.connection,
                CHILD_NOTIFICATIONS.mcpChanged,
                { sessionId: id },
              );
            }
          }
          return result.restartRequired;
        })();
        this.generatedUiReloads.set(session, { enabled, completion });
        try {
          return await completion;
        } finally {
          if (this.generatedUiReloads.get(session)?.completion === completion) {
            this.generatedUiReloads.delete(session);
          }
        }
      }),
    );
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        restartRequired ||= result.value;
      } else {
        restartRequired = true;
        debugLogger.warn(
          `Generated UI setting reload failed for session ${sessions[index]![0]}: ${result.reason}`,
        );
      }
    });
    return { restartRequired };
  }

  /**
   * Resolve the workspace root for the session-aware `qwen/settings/*` +
   * `qwen/permissions/*` handlers — the ones whose write and read-back share
   * the resolved coordinate. The handlers whose status/apply routes are
   * workspace-global (`setMcpServer`, `removeMcpServer`, `setHook`,
   * `removeHook`, `setExtensionSetting`) deliberately do NOT resolve
   * `sessionId`: their write would land in the session's worktree while the
   * status and reload routes keep reading the bootstrap workspace, so the
   * handler would answer "saved" for a server no route ever lists or applies.
   * Those five resolve `requestedCwd || this.config.getTargetDir()` instead
   * (`||`, not `??`: a present-but-empty `cwd` is not a workspace and falls to
   * the bootstrap dir like an absent one).
   *
   * `sessionId` names the requesting session, whose own Config is
   * relocated to its worktree; without one the daemon's bootstrap
   * `this.config` is used — nothing relocates the agent-level Config, so that
   * is the boot workspace and swapping `process.cwd()` for
   * `this.config.getTargetDir()` is a no-op there. An unresolvable `sessionId`
   * is rejected rather than silently retargeting the read/write to the
   * bootstrap workspace, whose trust decision and settings the caller never
   * selected.
   */
  private settingsCwdFor(
    requestedCwd: string | undefined,
    params: Record<string, unknown>,
  ): string {
    // An explicit `cwd` from the request wins outright: the `sessionId` lookup
    // below only exists to resolve the session's own workspace root when the
    // caller did not name one, so a well-targeted request must not be rejected
    // over a field the resolver will not use.
    if (requestedCwd) {
      return requestedCwd;
    }
    const sessionId = params['sessionId'];
    if (sessionId !== undefined && sessionId !== null) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        // A present-but-malformed `sessionId` (a number, an object, an empty
        // string) is a caller error, not "absent": falling through would
        // silently read/write the bootstrap workspace the caller never
        // selected.
        throw RequestError.invalidParams(
          undefined,
          'Invalid sessionId: expected a non-empty string',
        );
      }
      const session = this.sessions.get(sessionId);
      if (!session) {
        throw new RequestError(-32004, `Session not found: ${sessionId}`, {
          errorKind: 'session_not_found',
          sessionId,
        });
      }
      // Resolve the session's stable workspace root, not its live cwd:
      // `session/cd` relocates `config.targetDir` into a subdirectory that
      // carries no `.qwen/settings.json`, while `storage` stays bound to the
      // admission workspace (`relocateWorkingDirectory` runs with
      // `skipArtifactMigration: true`, so it never replaces `storage`). The
      // live cwd would make all twelve handlers read/write a stray
      // `<subdir>/.qwen/settings.json` after a single cd.
      return sessionWorkspaceRoot(session.getConfig());
    }
    return this.config.getTargetDir();
  }

  private async buildCoreSettings(
    settings: LoadedSettings,
    cwd: string,
  ): Promise<Record<string, unknown>> {
    const userSettings = settings.user.settings as Record<string, unknown>;
    const workspaceSettings = settings.workspace.settings as Record<
      string,
      unknown
    >;
    const mergedSettings = settings.merged as Record<string, unknown>;

    let extensionManager: ExtensionManager;
    let extensions: ReturnType<ExtensionManager['getLoadedExtensions']> = [];
    try {
      extensionManager = new ExtensionManager({
        workspaceDir: cwd,
        isWorkspaceTrusted: settings.isTrusted,
        locale: getCurrentLanguage(),
      });
      await extensionManager.refreshCache();
      extensions = extensionManager.getLoadedExtensions();
    } catch (error) {
      debugLogger.warn(
        'Extension loading failed, continuing without extensions:',
        error,
      );
    }

    const extensionEntries = await Promise.all(
      extensions.map(async (extension) => {
        const { config, id } = extension;
        const pathOptions =
          extensionManager.getExtensionSettingsPathOptions(extension);
        const readEnv = (scope: ExtensionSettingScope) =>
          getScopedEnvContents(config, id, scope, pathOptions);
        const userEnv = await readEnv(ExtensionSettingScope.USER);
        const workspaceEnv = await readEnv(ExtensionSettingScope.WORKSPACE);
        const settingDefs = extension.settings ?? [];
        return {
          id: extension.id,
          name: extension.name,
          displayName: extension.displayName,
          version: extension.version,
          isActive: extension.isActive,
          path: extension.path,
          commands: extension.commands ?? [],
          skills: (extension.skills ?? []).map((skill) => skill.name),
          mcpServers: Object.keys(extension.config.mcpServers ?? {}),
          settings: settingDefs.map((setting) => {
            const userValue = userEnv[setting.envVar];
            const workspaceValue = workspaceEnv[setting.envVar];
            const projectDefaults = pathOptions.projectDefaults;
            const declaredValue =
              !setting.sensitive &&
              projectDefaults &&
              Object.hasOwn(projectDefaults, setting.envVar)
                ? projectDefaults[setting.envVar]
                : undefined;
            const hasWorkspaceValue = workspaceValue !== undefined;
            const hasUserValue = userValue !== undefined;
            const effectiveValue = workspaceValue ?? declaredValue ?? userValue;
            const effectiveScope =
              hasWorkspaceValue || declaredValue !== undefined
                ? 'workspace'
                : hasUserValue
                  ? 'user'
                  : undefined;
            return {
              name: setting.name,
              description: setting.description,
              envVar: setting.envVar,
              sensitive: !!setting.sensitive,
              userValue: setting.sensitive ? undefined : userValue,
              workspaceValue: setting.sensitive ? undefined : workspaceValue,
              effectiveValue: setting.sensitive ? undefined : effectiveValue,
              effectiveScope,
              hasUserValue,
              hasWorkspaceValue,
            };
          }),
        };
      }),
    );

    const activeExtensions = extensions.filter(
      (extension) => extension.isActive,
    );
    const extensionMcpServers = activeExtensions.flatMap((extension) =>
      readMcpServers(
        { mcpServers: extension.config.mcpServers ?? {} },
        'extension',
      ).map((entry) => ({
        ...entry,
        server: {
          ...entry.server,
          extensionName: extension.displayName ?? extension.name,
        },
      })),
    );
    const extensionHooks = activeExtensions.flatMap((extension) =>
      readHooks(
        { hooks: extension.hooks ?? {} },
        'extension',
        extension.displayName ?? extension.name,
      ),
    );

    // Build the merged MCP/hook lists from the user and workspace settings
    // separately so each entry keeps its real scope label. Reading
    // mergedSettings with a single 'workspace' label mislabeled user-scope
    // servers/hooks. MCP servers are keyed by name, so dedupe with workspace
    // overriding user (matching the merged/effective semantics); hooks stack
    // across scopes, so they are concatenated.
    const mergedMcpByName = new Map<
      string,
      ReturnType<typeof readMcpServers>[number]
    >();
    for (const entry of readMcpServers(userSettings, 'user')) {
      mergedMcpByName.set(entry.name, entry);
    }
    if (settings.isTrusted) {
      for (const entry of readMcpServers(workspaceSettings, 'workspace')) {
        mergedMcpByName.set(entry.name, entry);
      }
    }
    const userHooks = readHooks(
      userSettings,
      'user',
      undefined,
      settings.user.originalSettings?.hooks,
    );
    const workspaceHooks = readHooks(
      workspaceSettings,
      'workspace',
      undefined,
      settings.workspace.originalSettings?.hooks,
    );
    const mergedHooks = [
      ...userHooks,
      ...(settings.isTrusted ? workspaceHooks : []),
    ];

    return {
      user: {
        path: settings.user.path,
        values: readCoreSettingValues(userSettings),
        mcpServers: readMcpServers(userSettings, 'user'),
        hooks: userHooks,
      },
      workspace: {
        path: settings.workspace.path,
        values: readCoreSettingValues(workspaceSettings),
        mcpServers: readMcpServers(workspaceSettings, 'workspace'),
        hooks: workspaceHooks,
      },
      merged: {
        values: readCoreSettingValues(mergedSettings),
        mcpServers: [...mergedMcpByName.values(), ...extensionMcpServers],
        hooks: [...mergedHooks, ...extensionHooks],
      },
      extensions: extensionEntries,
      isTrusted: settings.isTrusted,
    };
  }

  private syncLivePermissionManagers(
    before: PermissionRuleSet,
    after: PermissionRuleSet,
    settingScope: SettingScope,
    settingsCwd: string,
    strict = false,
  ): void {
    // The live manager holds the scopes' rules merged, without provenance:
    // removing the raw rule would also drop a copy another scope still
    // provides. Diff only the layer that changed, and for each removal check
    // the target session's remaining effective rules — its workspace can
    // differ from the one this request came from.
    const effectiveRulesByWorkspace = new Map<string, PermissionRuleSet>();
    for (const ruleType of PERMISSION_RULE_TYPES) {
      const oldRules = new Set(before[ruleType]);
      const newRules = new Set(after[ruleType]);
      const removed = before[ruleType].filter((rule) => !newRules.has(rule));
      const added = after[ruleType].filter((rule) => !oldRules.has(rule));

      if (removed.length === 0 && added.length === 0) continue;

      for (const session of this.sessions.values()) {
        const sessionWorkspace = sessionWorkspaceRoot(session.getConfig());
        if (settingScope === SettingScope.Workspace) {
          // A workspace-scoped write only applies to sessions bound to the
          // workspace it landed in. `settingsCwd` is the requesting session's
          // stable workspace root; skip sessions in other workspaces so a
          // worktree's grant/deny doesn't fan out to every live session with
          // no record in their own settings files.
          if (
            canonicalWorkspacePath(sessionWorkspace) !==
            canonicalWorkspacePath(settingsCwd)
          ) {
            continue;
          }
        }
        const pm = session.getConfig().getPermissionManager?.();
        if (!pm) continue;
        // Isolate per-session failures: a stale/broken permission manager for
        // one session must not abort syncing the rest (settings are already
        // persisted, so the in-memory sync is best-effort).
        try {
          if (removed.length > 0) {
            const workspaceKey = canonicalWorkspacePath(sessionWorkspace);
            let effective = effectiveRulesByWorkspace.get(workspaceKey);
            if (!effective) {
              effective = readPermissionRuleSet(
                loadRequestSettings(sessionWorkspace).merged,
              );
              effectiveRulesByWorkspace.set(workspaceKey, effective);
            }
            for (const rule of removed) {
              if (!effective[ruleType].includes(rule)) {
                pm.removePersistentRule(rule, ruleType);
              }
            }
          }
          for (const rule of added) {
            pm.addPersistentRule(rule, ruleType);
          }
        } catch (error) {
          debugLogger.warn(
            `Failed to sync permission rules to a live session: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          if (strict) throw error;
        }
      }
    }
  }

  private mcpTransport(server: unknown): ServeMcpTransport {
    if (!server || typeof server !== 'object') return 'unknown';
    const s = server as Record<string, unknown>;
    if (s['type'] === 'sdk') return 'sdk';
    if (typeof s['httpUrl'] === 'string') return 'http';
    if (typeof s['url'] === 'string') return 'sse';
    if (typeof s['tcp'] === 'string') return 'websocket';
    if (typeof s['command'] === 'string') return 'stdio';
    return 'unknown';
  }

  private mcpStatus(status: MCPServerStatus): ServeMcpServerRuntimeStatus {
    switch (status) {
      case MCPServerStatus.CONNECTED:
        return 'connected';
      case MCPServerStatus.CONNECTING:
        return 'connecting';
      case MCPServerStatus.DISCONNECTED:
      default:
        return 'disconnected';
    }
  }

  private mcpCellStatus(
    status: MCPServerStatus,
    disabled: boolean,
  ): ServeStatus {
    if (disabled) return 'disabled';
    switch (status) {
      case MCPServerStatus.CONNECTED:
        return 'ok';
      case MCPServerStatus.CONNECTING:
        return 'warning';
      case MCPServerStatus.DISCONNECTED:
      default:
        return 'error';
    }
  }

  private discoveryState(config?: Config): ServeMcpDiscoveryState {
    if (
      this.workspaceMcpDiscoveryPromise &&
      (config === this.config || config === this.workspaceMcpDiscoveryConfig)
    ) {
      return 'in_progress';
    }
    let state = getMCPDiscoveryState();
    try {
      state =
        config?.getToolRegistry()?.getMcpClientManager().getDiscoveryState() ??
        state;
    } catch {
      // A discovery Config can still be constructing its tool registry.
    }
    switch (state) {
      case MCPDiscoveryState.IN_PROGRESS:
        return 'in_progress';
      case MCPDiscoveryState.COMPLETED:
        return 'completed';
      case MCPDiscoveryState.NOT_STARTED:
      default:
        return 'not_started';
    }
  }

  private async buildWorkspaceMcpStatus(
    config: Config,
    scope: 'workspace' | 'session' = 'workspace',
    sessionSettings?: LoadedSettings,
  ): Promise<ServeWorkspaceMcpStatus> {
    try {
      const workspaceCwd = liveWorkspaceCwd(config);
      const settings =
        sessionSettings ??
        loadFreshSettingsForWorkspace(
          this.config.getTargetDir(),
          config.getTargetDir(),
        );
      const userServers = settings.user?.settings.mcpServers ?? {};
      const systemDefaultServers =
        settings.systemDefaults?.settings.mcpServers ?? {};
      const servers = config.getMcpServers() ?? {};
      const approvals = loadMcpApprovals();

      // Pool snapshot for per-server `entryCount` + `entrySummary`.
      // Captured once outside the per-server loop. Absent when the
      // pool is disabled. Session snapshots intentionally omit these
      // workspace aggregates so another session cannot affect the result.
      let poolByName: Record<string, PoolSnapshotByNameRow> = {};
      let poolLiveClientTotal: number | undefined;
      if (scope === 'workspace') {
        try {
          const snap = this.mcpPool?.getSnapshot();
          if (snap) {
            poolByName = snap.byName;
            poolLiveClientTotal = snap.total;
          }
        } catch (err) {
          // Pool snapshot failures must not crash the wider status —
          // surface to stderr so silent regressions are visible without
          // depending on `debugLogger.debug` operator opt-in (matches
          // the budget-accounting fail-loud pattern below).
          process.stderr.write(
            `qwen serve: pool snapshot for workspace MCP status failed: ` +
              `${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      // Pull live accounting + budget config. When the workspace-scoped
      // budget controller is active, prefer its accounting. Manager
      // fall-back keeps the legacy per-session cell shape. Session snapshots
      // always use their Config's manager rather than workspace accounting.
      let clientCount: number | undefined;
      let clientBudget: number | undefined;
      let budgetMode: ServeMcpBudgetMode | undefined;
      let refusedSet: ReadonlySet<string> = new Set<string>();
      let budgetCellScope: 'workspace' | 'session' = 'session';
      const wsBudget = this.workspaceMcpBudget;
      if (scope === 'workspace' && wsBudget !== undefined) {
        budgetCellScope = 'workspace';
        clientCount = wsBudget.getReservedCount();
        clientBudget = wsBudget.getBudget();
        budgetMode = this.coerceBudgetMode(wsBudget.getMode());
        refusedSet = new Set(wsBudget.getRefusedServerNames());
      } else {
        try {
          const manager = config.getToolRegistry()?.getMcpClientManager();
          if (manager) {
            const accounting = manager.getMcpClientAccounting();
            clientCount = accounting.total;
            if (scope === 'workspace' && poolLiveClientTotal !== undefined) {
              // Count live pooled connections from the shared pool snapshot
              // (one entry shared by many sessions counts once) plus any
              // direct, non-pooled clients this manager holds.
              const directManager = manager as {
                getMcpDirectClientCount?: () => number;
              };
              const directCount =
                typeof directManager.getMcpDirectClientCount === 'function'
                  ? directManager.getMcpDirectClientCount()
                  : accounting.total;
              clientCount = poolLiveClientTotal + directCount;
            }
            clientBudget = manager.getMcpClientBudget();
            budgetMode = manager.getMcpBudgetMode();
            refusedSet = new Set(accounting.refusedServerNames);
          }
        } catch (err) {
          // Accounting failure must not crash the snapshot — the per-
          // server data is still useful even without budget overlay.
          process.stderr.write(
            `qwen serve: getMcpClientAccounting failed: ` +
              `${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      const sharedTokenStorage =
        scope === 'workspace' ? new MCPOAuthTokenStorage() : undefined;
      const manager = config.getToolRegistry()?.getMcpClientManager() as
        | {
            getServerTransportState?: (
              name: string,
            ) => 'live' | 'standby' | undefined;
          }
        | undefined;

      const configuredServers = await Promise.all(
        Object.entries(servers).map(async ([name, server]) => {
          const disabled = config.isMcpServerDisabled(name);
          let hasOAuthTokens: boolean | undefined;
          let hasOAuthTokensForEndpoint = false;
          if (sharedTokenStorage) {
            hasOAuthTokens = false;
            try {
              const credentials = await sharedTokenStorage.getCredentials(name);
              hasOAuthTokens = credentials !== null;
              hasOAuthTokensForEndpoint =
                credentials !== null &&
                credentialsBindToConfiguredUrl(credentials, server);
            } catch {
              // Match CLI: token lookup errors should not break /mcp status.
            }
          }
          const poolRow = poolByName[name];
          const rawStatus = poolRow
            ? aggregatePoolRowStatus(poolRow)
            : this.getMcpServerStatus(config, name);
          const transportState = resolveMcpTransportState({
            rawStatus,
            poolRow,
            manager,
            serverName: name,
          });
          const requiresAuth =
            scope === 'workspace' &&
            rawStatus !== MCPServerStatus.CONNECTED &&
            (mcpServerRequiresOAuth.get(name) === true ||
              (server.oauth?.enabled === true && !hasOAuthTokens));
          const refusedByBudget = refusedSet.has(name);
          // Config-disable takes precedence over budget-refusal.
          const effectivelyRefused = refusedByBudget && !disabled;
          const out: ServeWorkspaceMcpServerStatus = {
            kind: 'mcp_server',
            // Refused-by-budget shadows the raw status: the rawStatus
            // is `DISCONNECTED` (we never tried to connect), but the
            // operator-facing severity is `error` with an explanatory
            // errorKind rather than the generic disconnected `error`.
            status: effectivelyRefused
              ? 'error'
              : this.mcpCellStatus(rawStatus, disabled),
            name,
            mcpStatus: this.mcpStatus(rawStatus),
            ...(transportState !== undefined ? { transportState } : {}),
            transport: this.mcpTransport(server),
            disabled,
            ...(hasOAuthTokens !== undefined
              ? { hasOAuthTokens, hasOAuthTokensForEndpoint }
              : {}),
            ...(requiresAuth ? { requiresAuth: true } : {}),
          };
          if (isGatedMcpScope(server.scope)) {
            const approvalState = approvals.getState(
              scope === 'session'
                ? sessionWorkspaceRoot(config)
                : config.getWorkingDir(),
              name,
              server,
            );
            if (approvalState !== 'approved') {
              out.approvalState = approvalState;
              if (!disabled) {
                out.status = 'warning';
                out.mcpStatus = 'disconnected';
                delete out.transportState;
              }
            }
          }
          if (scope === 'workspace') {
            if (this.pendingMcpAuthentications.has(name)) {
              out.authenticationState = 'pending';
            } else {
              const authentication = this.mcpAuthenticationResults.get(name);
              if (authentication) {
                out.authenticationState = authentication.state;
                if (authentication.error) {
                  out.authenticationError = authentication.error;
                }
              }
            }
          }
          if (effectivelyRefused) {
            out.errorKind = 'budget_exhausted';
            out.disabledReason = 'budget';
            out.hint =
              'Raise --mcp-client-budget or remove servers from mcpServers config.';
          } else if (disabled) {
            out.disabledReason = 'config';
          }
          const description =
            server && typeof server === 'object'
              ? (server as { description?: unknown }).description
              : undefined;
          const extensionName =
            server && typeof server === 'object'
              ? (server as { extensionName?: unknown }).extensionName
              : undefined;
          if (typeof description === 'string') {
            out.description = description;
          }
          if (typeof extensionName === 'string') {
            out.extensionName = extensionName;
          }
          const transient =
            config.getTopTierMcpServers?.()?.[name] !== undefined ||
            config.getRuntimeMcpServers?.()[name] !== undefined;
          const origin = classifyMcpServerOrigin({
            name,
            server,
            extensionName: out.extensionName,
            isBundled: config.isBundledGeneratedUiServer?.(name) === true,
            isTransient: transient,
            userServers,
            systemDefaultServers,
          });
          out.configOrigin = origin.configOrigin;
          if (origin.source !== undefined) {
            out.source = origin.source;
          }
          out.removable = origin.removable;
          const serverConfig = projectDisplayServerConfig(config, name, server);
          if (serverConfig) {
            out.config = serverConfig;
          }
          // Pool entries enrichment.
          if (poolRow) {
            out.entryCount = poolRow.entryCount;
            out.entrySummary = poolRow.entrySummary.map((e) => ({
              entryIndex: e.entryIndex,
              refs: e.refs,
              status: this.mcpStatus(e.status),
            }));
          }
          // Resource / prompt counts ride the base status so the /mcp
          // dialog can render "Resources: N" / "Prompts: N" and gate the
          // resource-browser affordance without a separate round-trip.
          // Disabled servers are not discovered, so leave their counts
          // absent — mirrors the TUI ServerDetailStep gating.
          if (!disabled) {
            out.resourceCount = this.resolveServerMcpResources(
              config,
              name,
              scope === 'workspace',
            ).length;
            out.promptCount = this.resolveServerMcpPrompts(
              config,
              name,
              scope === 'workspace',
            ).length;
          }
          return out;
        }),
      );
      const poolOnlyServers =
        scope === 'workspace'
          ? projectPoolOnlyMcpServers({
              configuredNames: new Set(Object.keys(servers)),
              poolByName,
              isDisabled: (name) => config.isMcpServerDisabled(name),
              cellStatusOf: (rawStatus, disabled) =>
                this.mcpCellStatus(rawStatus, disabled),
              mapStatus: (rawStatus) => this.mcpStatus(rawStatus),
            })
          : [];

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        discoveryState: this.discoveryState(config),
        servers: [...configuredServers, ...poolOnlyServers],
        ...(clientCount !== undefined ? { clientCount } : {}),
        ...(clientBudget !== undefined ? { clientBudget } : {}),
        ...(budgetMode !== undefined ? { budgetMode } : {}),
        ...(budgetMode !== undefined
          ? {
              // Filter out config-disabled servers so the workspace
              // cell matches the per-server cell precedence.
              budgets: this.buildBudgetCells(
                clientCount ?? 0,
                clientBudget,
                budgetMode,
                Array.from(refusedSet).filter(
                  (n) => !config.isMcpServerDisabled(n),
                ).length,
                budgetCellScope,
              ),
            }
          : {}),
        ...(scope === 'workspace' && this.workspaceMcpDiscoveryError
          ? {
              errors: [
                this.errorCell(
                  'mcp',
                  new Error(this.workspaceMcpDiscoveryError),
                ),
              ],
            }
          : {}),
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: safeWorkspaceCwd(config),
        initialized: true,
        servers: [],
        errors: [this.errorCell('mcp', error)],
      };
    }
  }

  private async buildManagedWorkspaceMcpStatus(): Promise<ServeWorkspaceMcpStatus> {
    const config = this.getWorkspaceMcpConfig();
    const status = await this.buildWorkspaceMcpStatus(config);
    if (config === this.config) return status;
    const runtimeNames = new Set(
      Object.keys(this.config.getRuntimeMcpServers?.() ?? {}),
    );
    if (runtimeNames.size === 0) return status;
    const runtimeStatus = await this.buildWorkspaceMcpStatus(this.config);
    const errors = [
      ...(status.errors ?? []),
      ...(runtimeStatus.errors ?? []).filter(
        (candidate) =>
          !status.errors?.some(
            (existing) =>
              existing.kind === candidate.kind &&
              existing.status === candidate.status &&
              existing.error === candidate.error,
          ),
      ),
    ];
    return {
      ...status,
      servers: [
        ...status.servers.filter((server) => !runtimeNames.has(server.name)),
        ...runtimeStatus.servers.filter((server) =>
          runtimeNames.has(server.name),
        ),
      ],
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  private buildWorkspaceMcpToolsStatus(
    config: Config,
    serverName: string,
  ): ServeWorkspaceMcpToolsStatus {
    const workspaceCwd = safeWorkspaceCwd(config);
    try {
      const servers = config.getMcpServers() ?? {};
      if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: [],
          errors: [
            {
              kind: 'mcp_tools',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }

      let registry = config.getToolRegistry();
      let allTools = registry?.getAllTools() ?? [];
      if (
        allTools.filter(
          (t) => t instanceof DiscoveredMCPTool && t.serverName === serverName,
        ).length === 0
      ) {
        for (const session of this.getActiveSessions()) {
          const sessionRegistry = session.getConfig().getToolRegistry();
          const sessionTools = sessionRegistry?.getAllTools() ?? [];
          if (
            sessionTools.some(
              (t) =>
                t instanceof DiscoveredMCPTool && t.serverName === serverName,
            )
          ) {
            registry = sessionRegistry;
            allTools = sessionTools;
            break;
          }
        }
      }
      const tools: ServeWorkspaceMcpToolStatus[] = allTools
        .filter(
          (tool): tool is DiscoveredMCPTool =>
            tool instanceof DiscoveredMCPTool && tool.serverName === serverName,
        )
        .map((tool) => {
          const invalidReasons: string[] = [];
          if (!tool.name) invalidReasons.push('missing name');
          if (!tool.description) invalidReasons.push('missing description');
          const schema =
            tool.parameterSchema &&
            typeof tool.parameterSchema === 'object' &&
            !Array.isArray(tool.parameterSchema)
              ? (tool.parameterSchema as Record<string, unknown>)
              : undefined;
          const annotations =
            tool.annotations &&
            typeof tool.annotations === 'object' &&
            !Array.isArray(tool.annotations)
              ? (tool.annotations as Record<string, unknown>)
              : undefined;
          return {
            name: tool.name || '(unnamed)',
            serverToolName: tool.serverToolName,
            description: tool.description,
            ...(schema ? { schema } : {}),
            ...(annotations ? { annotations } : {}),
            isValid: invalidReasons.length === 0,
            ...(invalidReasons.length > 0
              ? { invalidReason: invalidReasons.join(', ') }
              : {}),
          };
        });

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        tools,
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        tools: [],
        errors: [this.errorCell('mcp_tools', error)],
      };
    }
  }

  /**
   * Resolve the resources discovered for one server, with the same
   * pool-mode fallback `buildWorkspaceMcpToolsStatus` uses for tools: the
   * workspace `Config`'s `ResourceRegistry` is authoritative in
   * single-session mode, but in pool mode resources are registered into
   * per-session registries (`SessionMcpView.applyResources`), leaving the
   * workspace registry empty. Workspace snapshots may fall back to the first
   * active session that has this server's resources; exact session snapshots
   * disable that fallback.
   */
  private resolveServerMcpResources(
    config: Config,
    serverName: string,
    allowSessionFallback = true,
  ): DiscoveredMCPResource[] {
    // Defensive optional-call mirrors useAtCompletion.ts: a partial Config
    // (older snapshot or a test stub) may not expose the registry accessor,
    // and a missing registry must degrade to "no resources" rather than
    // throwing and collapsing the whole /mcp status into an error cell.
    const resources =
      config.getResourceRegistry?.()?.getResourcesByServer(serverName) ?? [];
    if (resources.length > 0) {
      return resources;
    }
    if (!allowSessionFallback) {
      return resources;
    }
    for (const session of this.getActiveSessions()) {
      try {
        const sessionResources =
          session
            .getConfig()
            .getResourceRegistry?.()
            ?.getResourcesByServer(serverName) ?? [];
        if (sessionResources.length > 0) {
          return sessionResources;
        }
      } catch {
        // A degraded session must not collapse the base /workspace/mcp
        // status — skip it and keep scanning. (The counts ride that status,
        // so one bad session shouldn't blank out every server's row.)
      }
    }
    return resources;
  }

  /**
   * Resolve the prompts discovered for one server, mirroring
   * {@link resolveServerMcpResources}. Used only for the per-server
   * `promptCount` on the base status — prompts have no drill-down
   * endpoint (they surface as slash commands).
   */
  private resolveServerMcpPrompts(
    config: Config,
    serverName: string,
    allowSessionFallback = true,
  ): DiscoveredMCPPrompt[] {
    // Defensive optional-call — see resolveServerMcpResources.
    const prompts =
      config.getPromptRegistry?.()?.getPromptsByServer(serverName) ?? [];
    if (prompts.length > 0) {
      return prompts;
    }
    if (!allowSessionFallback) {
      return prompts;
    }
    for (const session of this.getActiveSessions()) {
      try {
        const sessionPrompts =
          session
            .getConfig()
            .getPromptRegistry?.()
            ?.getPromptsByServer(serverName) ?? [];
        if (sessionPrompts.length > 0) {
          return sessionPrompts;
        }
      } catch {
        // See resolveServerMcpResources — skip a degraded session.
      }
    }
    return prompts;
  }

  private buildWorkspaceMcpResourcesStatus(
    config: Config,
    serverName: string,
  ): ServeWorkspaceMcpResourcesStatus {
    const workspaceCwd = safeWorkspaceCwd(config);
    try {
      const servers = config.getMcpServers() ?? {};
      if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          resources: [],
          errors: [
            {
              kind: 'mcp_resources',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }

      const resources: ServeWorkspaceMcpResourceStatus[] =
        this.resolveServerMcpResources(config, serverName).map((resource) => ({
          uri: resource.uri,
          ...(typeof resource.name === 'string' ? { name: resource.name } : {}),
          ...(typeof resource.title === 'string'
            ? { title: resource.title }
            : {}),
          ...(typeof resource.description === 'string'
            ? { description: resource.description }
            : {}),
          ...(typeof resource.mimeType === 'string'
            ? { mimeType: resource.mimeType }
            : {}),
          ...(typeof resource.size === 'number' ? { size: resource.size } : {}),
        }));

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        resources,
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        resources: [],
        errors: [this.errorCell('mcp_resources', error)],
      };
    }
  }

  /**
   * Build the MCP budget status cells exposed on `GET /workspace/mcp`.
   *
   * Cell `status` semantics:
   *   - `error`   — refusals happened this pass (enforce mode only)
   *   - `warning` — live count crossed 75% of budget
   *   - `ok`      — under threshold (or `off` mode)
   *
   * `liveCount` is the connected-client count (for operator
   * observability), while enforcement uses `reservedSlots.size` to
   * prevent capacity races.
   */
  private buildBudgetCells(
    liveCount: number,
    budget: number | undefined,
    mode: ServeMcpBudgetMode,
    refusedCount: number,
    scope: 'workspace' | 'session' = 'session',
  ): ServeMcpBudgetStatusCell[] {
    // When mode is 'off', return empty — no budget surface to show.
    if (mode === 'off') return [];
    let status: ServeStatus = 'ok';
    let errorKind: ServeErrorKind | undefined;
    let hint: string | undefined;
    if (refusedCount > 0) {
      status = 'error';
      errorKind = 'budget_exhausted';
      hint =
        'Raise --mcp-client-budget or remove servers from mcpServers config.';
    } else if (
      budget !== undefined &&
      budget > 0 &&
      liveCount >= MCP_BUDGET_WARN_FRACTION * budget
    ) {
      status = 'warning';
      hint = `Live MCP clients are above ${Math.round(
        MCP_BUDGET_WARN_FRACTION * 100,
      )}% of the configured budget.`;
    }
    const cell: ServeMcpBudgetStatusCell = {
      kind: 'mcp_budget',
      // `scope` is 'workspace' when the workspace budget controller is
      // active, otherwise 'session' for legacy per-session caps.
      scope,
      status,
      liveCount,
      mode,
      refusedCount,
    };
    if (budget !== undefined) cell.budget = budget;
    if (errorKind) cell.errorKind = errorKind;
    if (hint) cell.hint = hint;
    return [cell];
  }

  /** Map core `McpBudgetMode` to protocol `ServeMcpBudgetMode`. */
  private coerceBudgetMode(mode: McpBudgetMode): ServeMcpBudgetMode {
    return mode;
  }

  private errorCell(
    kind: string,
    error: unknown,
    errorKind?: ServeErrorKind,
  ): ServeStatusCell {
    const inferred = errorKind ?? mapDomainErrorToErrorKind(error);
    return {
      kind,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      ...(inferred ? { errorKind: inferred } : {}),
    };
  }

  /**
   * Keeps the extension-derived half of the skill snapshot self-healing.
   *
   * Skills have a watcher (`SkillManager.startWatching`); extensions do not, so
   * without this the child would never notice an extension installed, removed,
   * enabled, or disabled outside the daemon — and extension-level skills are
   * derived from that set, so a skill-watcher tick alone cannot recover it.
   *
   * The check is one `readdir` plus a bounded number of `stat`s, and refreshes
   * only when the sources actually moved, so a steady-state read still parses
   * no manifest and no `SKILL.md`. Failures are logged and swallowed: a status
   * read must not fail because revalidation could not run.
   *
   * Skipped in safe and bare mode. Those modes deliberately never populate the
   * extension cache (`Config.initialize` omits the refresh), and the snapshot
   * derives extension skills from `getExtensions()` — so revalidating here
   * would load the extensions those modes exist to exclude.
   */
  private async revalidateExtensionSources(config: Config): Promise<void> {
    // Everything here is inside the boundary, mode check included: this must not
    // be able to fail a status read no matter which accessor misbehaves.
    try {
      if (config.isSafeMode() || config.getBareMode()) return;
      const changed = await config
        .getExtensionManager()
        .refreshCacheIfSourcesChanged();
      if (!changed) return;
      await config.getSkillManager()?.refreshCache();
    } catch (error) {
      debugLogger.warn('Extension source revalidation failed:', error);
    }
  }

  private ensureBootstrapSkillManager(config: Config): Promise<void> {
    return ensureStandbyBootstrapSkillManager(
      this.standbyOnlyLightweightBootstrap,
      this.config,
      config,
    );
  }

  private async buildWorkspaceSkillsStatus(
    config: Config,
    settings: LoadedSettings,
  ): Promise<WorkspaceSkillsResult> {
    await this.ensureBootstrapSkillManager(config);
    const skillManager = config.getSkillManager();
    if (!skillManager) {
      // No manager means nothing has been enumerated and nothing ever will be
      // on this config — report that rather than an empty "initialized" list,
      // which the daemon would latch as a valid snapshot and then keep serving
      // in preference to its own local enumeration.
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: liveWorkspaceCwd(config),
        initialized: false,
        skills: [],
      };
    }

    await this.revalidateExtensionSources(config);

    try {
      const skills = skillManager.getCachedSkills();
      if (skills === null) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd: liveWorkspaceCwd(config),
          initialized: false,
          skills: [],
        };
      }
      const resolved = resolveSkillSettings(settings);
      const disablements = new Map(
        Array.from(config.getDisabledSkillNames(), (name) => {
          const normalizedName = name.trim().toLowerCase();
          return [
            normalizedName,
            resolved.disablements.get(normalizedName) ??
              ({ reason: 'hard' } as const),
          ] as const;
        }),
      );
      const inactiveSkillRefs = inactiveExtensionSkillRefs(config);
      const skillsByKey = new Map(
        skills.map((skill) => [
          `${skill.level}:${skill.extensionName ?? ''}:${skill.name}`,
          mapSkillConfigToStatus(skill, disablements, {
            disabled: isInactiveExtensionSkill(skill, inactiveSkillRefs),
            enabled: config.isSkillEnabled(skill),
          }),
        ]),
      );
      for (const extension of config.getExtensions()) {
        if (extension.isActive) continue;
        for (const skill of extension.skills ?? []) {
          const extensionName = extension.name;
          // The registry rows above key on the qualified name; the manifest
          // still holds the authored spelling. Qualify it here or the two keys
          // never meet, and a stale registry row plus its manifest entry emit
          // the same skill twice under two names.
          const key = `extension:${extensionName}:${qualifySkillName(
            extensionName,
            skill.name,
          )}`;
          if (skillsByKey.has(key)) continue;
          skillsByKey.set(
            key,
            mapSkillConfigToStatus(
              {
                ...skill,
                // Carry the qualified name like the registry rows do: a
                // surface that persists this row's name verbatim (the web
                // shell's Enable toggle) would otherwise write a bare entry
                // that can never grant once the extension activates.
                name: qualifySkillName(extensionName, skill.name),
                authoredName: skill.name,
                level: 'extension',
                extensionName,
                extensionDisplayName: extension.displayName,
              },
              disablements,
              { disabled: true },
            ),
          );
        }
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: liveWorkspaceCwd(config),
        initialized: true,
        skills: Array.from(skillsByKey.values()).sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: liveWorkspaceCwd(config),
        initialized: false,
        skills: [],
        errors: [this.errorCell('skills', error)],
      };
    }
  }

  private async buildSessionResourcesStatus(
    sessionId: string,
  ): Promise<ServeSessionResourcesStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const settings = session.getSettings();
    const [skills, mcp] = await Promise.all([
      this.buildWorkspaceSkillsStatus(config, settings),
      this.buildWorkspaceMcpStatus(config, 'session', settings),
    ]);
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: liveWorkspaceCwd(config),
      skills,
      mcp,
    };
  }

  private buildWorkspaceProvidersStatus(
    config: Config,
    workspaceModelPreferences: boolean,
  ): WorkspaceProvidersResult {
    try {
      const workspaceCwd = liveWorkspaceCwd(config);
      // Sole caller passes the daemon-level config, so both coordinates would
      // be the same directory: the guard could never take its foreign branch.
      const settings = loadSettingsCached(workspaceCwd);
      const preferences =
        workspaceModelPreferences &&
        settings.isTrusted &&
        this.isTrustedManagedParent() &&
        !this.conversationsRuntimeProvenance &&
        this.hostExecutionEngine !== 'managed'
          ? settings.merged.model?.preferences
          : undefined;
      const currentAuthType = config.getAuthType?.();
      const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
      const currentModelId = activeRuntimeSnapshot
        ? activeRuntimeSnapshot.id
        : (config.getModel() || '').trim();
      const hasCurrentModel = currentModelId.length > 0;
      const currentAuth = activeRuntimeSnapshot?.authType ?? currentAuthType;
      const models = config.getAllConfiguredModels();
      const resolvedModels = new Map(
        models.map((model) => [
          model,
          !model.isRuntimeModel
            ? config.getResolvedModelConfig?.(
                model.authType,
                model.id,
                model.registryBaseUrl,
              )
            : undefined,
        ]),
      );
      const allModelOptions = buildAcpModelOptions(models);
      const discovered = config.getSubscriptionModelIds?.();
      const modelOptions = allModelOptions.filter(
        ({ model }) =>
          model.authType !== AuthType.QWEN_SUBSCRIPTION ||
          !discovered ||
          discovered.includes(model.id),
      );
      const reasoningSnapshot = captureReasoningSnapshot(
        models.map((model) => ({
          ...model,
          baseUrl: resolvedModels.get(model)?.baseUrl ?? model.baseUrl,
          capabilities: {
            ...model.capabilities,
            reasoning:
              model.capabilities?.reasoning ??
              resolvedModels.get(model)?.capabilities?.reasoning,
          },
        })),
      );
      const currentAcpModelId = hasCurrentModel
        ? getCurrentAcpModelId(
            allModelOptions,
            currentModelId,
            currentAuth,
            activeRuntimeSnapshot
              ? undefined
              : config.getCurrentModelRegistryBaseUrl?.(),
          )
        : undefined;
      const providers = new Map<string, ServeWorkspaceProviderStatus>();

      for (const option of filterModelEntriesForDisplay(modelOptions)) {
        const { model, effectiveModelId, modelId } = option;
        const authType = String(model.authType);
        let provider = providers.get(authType);
        if (!provider) {
          provider = {
            kind: 'model_provider',
            status: 'ok',
            authType,
            current: false,
            models: [],
          };
          providers.set(authType, provider);
        }

        const isCurrent =
          currentAuth === model.authType && currentAcpModelId === modelId;
        const resolved = resolvedModels.get(model);
        const live =
          isCurrent && model.authType === AuthType.USE_OPENAI
            ? config.getContentGeneratorConfig?.()
            : undefined;
        const activeUrl =
          live?.model === model.id && live.authType === model.authType
            ? live.baseUrl
            : undefined;
        const generation: ContentGeneratorConfig = {
          ...resolved?.generationConfig,
          model: model.id,
          authType: model.authType,
          baseUrl: activeUrl ?? resolved?.baseUrl,
          reasoningSnapshot,
          reasoningRouteBaseUrl: model.registryBaseUrl ?? null,
        };
        const savedReasoning =
          model.authType === AuthType.QWEN_SUBSCRIPTION && !model.visionOnly
            ? preferences?.[
                getModelPreferenceKey(
                  authType,
                  model.id,
                  QWEN_SUBSCRIPTION_BASE_URL,
                )
              ]?.reasoning
            : undefined;
        const configOptions = model.isRuntimeModel
          ? undefined
          : buildModelReasoningRoutePreview(
              generation,
              resolveReasoningForModel(undefined, generation),
              settings.merged.model?.reasoningEffort,
              modelId.startsWith(ACP_ROUTE_ID_PREFIX),
              savedReasoning,
              model.thinkingStrength,
            );
        const providerModel: ServeWorkspaceProviderModel = {
          purpose: getModelConfigurationPurpose(model),
          channelKey: catalogChannelKey(config, model),
          modelId,
          baseModelId: parseAcpBaseModelId(effectiveModelId),
          name: model.label,
          ...(model.description !== undefined
            ? { description: model.description }
            : {}),
          contextLimit:
            model.contextWindowSize ??
            tokenLimit(effectiveModelId, 'input', { baseUrl: model.baseUrl }),
          ...(model.modalities !== undefined
            ? { modalities: model.modalities }
            : {}),
          ...(model.baseUrl !== undefined
            ? { baseUrl: sanitizeProviderBaseUrl(model.baseUrl) }
            : {}),
          ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
          isCurrent,
          isRuntime: model.isRuntimeModel === true,
          ...(configOptions ? { configOptions } : {}),
        };
        provider.models.push(providerModel);
        if (isCurrent) provider.current = true;
      }

      const cgConfig = config.getContentGeneratorConfig?.();
      const baseUrl = cgConfig?.baseUrl || undefined;
      const fastModelId = this.settings.merged?.fastModel || undefined;

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        ...(currentAuth || currentAcpModelId
          ? {
              current: {
                ...(currentAuth ? { authType: String(currentAuth) } : {}),
                ...(currentAcpModelId ? { modelId: currentAcpModelId } : {}),
                ...(baseUrl
                  ? { baseUrl: sanitizeProviderBaseUrl(baseUrl) }
                  : {}),
                // The persisted selector can carry a userinfo-bearing
                // baseUrl suffix; publish the credential-stripped form.
                ...(fastModelId
                  ? { fastModelId: publicAuxModelSelectorValue(fastModelId) }
                  : {}),
              },
            }
          : {}),
        providers: [...providers.values()],
      };
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: safeWorkspaceCwd(config),
        initialized: true,
        providers: [],
        errors: [this.errorCell('providers', error)],
      };
    }
  }

  private async buildAcpPreflightCells(
    config: Config,
  ): Promise<WorkspacePreflightResult> {
    // Drive emission order from the shared `ACP_PREFLIGHT_KINDS` constant
    // (also consumed by `createIdleAcpPreflightCells` from
    // `@qwen-code/acp-bridge/status`)
    // so the idle-placeholder list and the live builder cannot drift —
    // adding a new ACP kind in the constant flags any builder dispatch
    // gap as a TS exhaustiveness error in the switch below, instead of
    // silently dropping the cell from one path or the other.
    const builders: Record<
      AcpPreflightKind,
      () => ServePreflightCell | Promise<ServePreflightCell>
    > = {
      auth: () => this.buildAuthPreflightCell(config),
      mcp_discovery: () => this.buildMcpDiscoveryPreflightCell(config),
      skills: () => this.buildSkillsPreflightCell(config),
      providers: () => this.buildProvidersPreflightCell(config),
      tool_registry: () => this.buildToolRegistryPreflightCell(config),
      egress: () => ({
        kind: 'egress',
        status: 'not_started',
        locality: 'acp',
        hint: 'egress probing not yet implemented',
      }),
    };
    const cells: ServePreflightCell[] = [];
    for (const kind of ACP_PREFLIGHT_KINDS) {
      cells.push(await builders[kind]());
    }
    return { cells };
  }

  private acpCell(
    kind: ServePreflightKind,
    spec: Omit<ServePreflightCell, 'kind' | 'locality'>,
  ): ServePreflightCell {
    return { kind, locality: 'acp', ...spec };
  }

  /**
   * Pure auth preflight check. First looks up the well-known env var keys
   * for the configured auth method, then falls back to the API key already
   * resolved into the generation config (which folds settings.security.auth.apiKey,
   * provider envKey from settings.env, and CLI flags into a single value).
   *
   * Deliberately does NOT call `validateAuthMethod` from `cli/config/auth.ts`:
   * that helper has side effects (reloads `.env` from disk via
   * `loadEnvironment`, writes `process.env['GOOGLE_GENAI_USE_VERTEXAI']` for
   * Vertex auth) which would let a read-only `GET /workspace/preflight`
   * mutate daemon state and produce torn snapshots when racing
   * `GET /workspace/env`. Full validation still happens at session start.
   */
  private buildAuthPreflightCell(config: Config): ServePreflightCell {
    try {
      const authType = config.getAuthType?.();
      if (!authType) {
        return this.acpCell('auth', {
          status: 'warning',
          errorKind: 'auth_env_error',
          error: 'No auth method configured.',
          hint: 'Run `qwen` and complete the auth flow, or set a provider env var.',
          detail: { source: 'none', hasToken: false },
        });
      }
      const apiKeyVars = AUTH_PREFLIGHT_ENV_KEYS[String(authType)] ?? [];
      const presentVar = apiKeyVars.find((name: string) =>
        Boolean(process.env[name]),
      );
      let hasToken = Boolean(presentVar);
      if (
        !hasToken &&
        !AUTH_PREFLIGHT_WAIVED_AUTH_TYPES.has(String(authType))
      ) {
        const resolvedApiKey = config
          .getModelsConfig()
          .getGenerationConfig()?.apiKey;
        if (resolvedApiKey) {
          hasToken = true;
        }
      }
      // Keyless Vertex: a configured project selects the ADC path, but it is
      // routing configuration, not evidence that a usable credential exists.
      // Report indeterminate rather than a confirmed token and let the session
      // boot settle it.
      if (
        !hasToken &&
        authType === AuthType.USE_VERTEX_AI &&
        hasVertexProjectConfigured()
      ) {
        return this.acpCell('auth', {
          status: 'unknown',
          hint: 'Vertex AI is configured for Application Default Credentials; whether they resolve is only known at session start.',
          detail: {
            source: String(authType),
            hasToken: 'unknown' as const,
            envVarCandidates: apiKeyVars,
          },
        });
      }
      // No env-var registration → either OAuth-style auth (qwen-oauth) or
      // a custom provider whose key is sourced from settings rather than
      // env. If the resolved generation config already contains an apiKey
      // we can report 'ok'; otherwise surface 'unknown' so the SDK
      // consumer defers to the `/session` boot for definitive validation.
      if (apiKeyVars.length === 0) {
        return this.acpCell('auth', {
          status: hasToken ? 'ok' : 'unknown',
          ...(hasToken
            ? {}
            : {
                hint: 'Auth credentials for this provider are not env-keyed; full validation runs at session start.',
              }),
          detail: {
            source: String(authType),
            hasToken: hasToken || ('unknown' as const),
            envVarCandidates: [],
          },
        });
      }
      return this.acpCell('auth', {
        status: hasToken ? 'ok' : 'warning',
        ...(hasToken
          ? {}
          : {
              errorKind: 'auth_env_error' as const,
              error: `None of the env vars [${apiKeyVars.join(', ')}] is set for authType '${String(authType)}'.`,
              hint: `Set one of: ${apiKeyVars.join(' / ')}.`,
            }),
        detail: {
          source: String(authType),
          hasToken,
          envVarCandidates: apiKeyVars,
          ...(presentVar ? { presentVar } : {}),
        },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'auth_env_error';
      return this.acpCell('auth', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildMcpDiscoveryPreflightCell(config: Config): ServePreflightCell {
    try {
      const discovery = this.discoveryState(config);
      const servers = config.getMcpServers() ?? {};
      const total = Object.keys(servers).length;
      // Today `MCPServerStatus` is `{CONNECTED, CONNECTING, DISCONNECTED}`,
      // but a future state (e.g. `ERROR`, `NEEDS_AUTH`) could be added.
      // Bucketing it as `disconnected` would silently lose the distinction
      // between "credential failed" and "idle, will spawn on demand".
      // Track an explicit `unknown` count so unrecognized states surface in
      // the cell `detail` rather than disappearing.
      const counts = {
        connected: 0,
        connecting: 0,
        disconnected: 0,
        unknown: 0,
      };
      for (const name of Object.keys(servers)) {
        const raw = getMCPServerStatus(name);
        switch (raw) {
          case MCPServerStatus.CONNECTED:
            counts.connected += 1;
            break;
          case MCPServerStatus.CONNECTING:
            counts.connecting += 1;
            break;
          case MCPServerStatus.DISCONNECTED:
            counts.disconnected += 1;
            break;
          default:
            counts.unknown += 1;
            break;
        }
      }
      const detail = { discoveryState: discovery, total, ...counts };

      if (total === 0) {
        return this.acpCell('mcp_discovery', {
          status: 'ok',
          detail,
          hint: 'No MCP servers configured.',
        });
      }
      if (counts.unknown > 0) {
        return this.acpCell('mcp_discovery', {
          status: 'warning',
          errorKind: 'protocol_error',
          error: `${counts.unknown}/${total} MCP server(s) in an unrecognized state.`,
          detail,
        });
      }
      if (counts.disconnected > 0 && discovery === 'completed') {
        return this.acpCell('mcp_discovery', {
          status: 'error',
          errorKind: 'protocol_error',
          error: `${counts.disconnected}/${total} MCP server(s) disconnected after discovery.`,
          detail,
        });
      }
      if (counts.connecting > 0 || discovery === 'in_progress') {
        // No `errorKind`: this is a normal transitional state (just-spawned
        // MCP servers haven't completed their handshake yet), not an
        // `init_timeout`. The latter would push SDK consumers to render
        // timeout-specific remediation ("increase init timeout") when the
        // correct user action is simply "wait or retry shortly". A real
        // timeout surfaces via `BridgeTimeoutError` from the bridge's
        // `withTimeout`, mapped through `mapDomainErrorToErrorKind`.
        return this.acpCell('mcp_discovery', {
          status: 'warning',
          error: `${counts.connecting}/${total} MCP server(s) still connecting.`,
          detail,
        });
      }
      return this.acpCell('mcp_discovery', { status: 'ok', detail });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err);
      return this.acpCell('mcp_discovery', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(errorKind ? { errorKind } : {}),
      });
    }
  }

  private async buildSkillsPreflightCell(
    config: Config,
  ): Promise<ServePreflightCell> {
    // Whole body wrapped in try so a Config getter that throws
    // synchronously (mock-style or future Config refactor) doesn't escape
    // out of `buildAcpPreflightCells` and 500 the whole envelope.
    try {
      await this.ensureBootstrapSkillManager(config);
      const skillManager = config.getSkillManager();
      if (!skillManager) {
        return this.acpCell('skills', {
          status: 'disabled',
          // `disabled` here is the structural state — Config has no
          // SkillManager attached. That can mean the user opted out OR a
          // mis-config silently dropped the manager; preflight cannot
          // distinguish the two without settings introspection. Hint
          // surfaces the ambiguity so operators investigate when
          // unexpected.
          hint: 'No SkillManager attached to Config; verify settings if you expected skills to load.',
          detail: { configured: false },
        });
      }
      const skills = await skillManager.listSkills();
      return this.acpCell('skills', {
        status: 'ok',
        detail: { count: skills.length },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err);
      return this.acpCell('skills', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(errorKind ? { errorKind } : {}),
      });
    }
  }

  private buildProvidersPreflightCell(config: Config): ServePreflightCell {
    try {
      const models = config
        .getAllConfiguredModels()
        .filter((model) => !model.imageOnly);
      const authType = config.getAuthType?.();
      if (models.length === 0) {
        // `authType` set but zero models = the next `POST /session` will
        // fail. Report `error`, not `warning`: the daemon literally cannot
        // serve a prompt in this state.
        return this.acpCell('providers', {
          status: authType ? 'error' : 'disabled',
          ...(authType ? { errorKind: 'auth_env_error' } : {}),
          ...(authType
            ? {
                error: `No model configured for authType ${String(authType)}.`,
              }
            : {}),
          detail: { count: 0, authType: authType ? String(authType) : null },
        });
      }
      const authTypes = new Set(models.map((m) => String(m.authType)));
      return this.acpCell('providers', {
        status: 'ok',
        detail: {
          count: models.length,
          providers: [...authTypes],
        },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'auth_env_error';
      return this.acpCell('providers', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildToolRegistryPreflightCell(config: Config): ServePreflightCell {
    try {
      const registry = config.getToolRegistry();
      if (!registry) {
        return this.acpCell('tool_registry', {
          status: 'error',
          errorKind: 'protocol_error',
          error: 'Tool registry is not initialized.',
        });
      }
      const tools = registry.getAllTools();
      return this.acpCell('tool_registry', {
        status: 'ok',
        detail: { count: tools.length },
      });
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'protocol_error';
      return this.acpCell('tool_registry', {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        errorKind,
      });
    }
  }

  private buildWorkspaceToolsStatus(config: Config): ServeWorkspaceToolsStatus {
    const workspaceCwd = safeWorkspaceCwd(config);
    try {
      const registry = config.getToolRegistry();
      if (!registry) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          initialized: true,
          acpChannelLive: true,
          tools: [],
          errors: [
            {
              kind: 'tools',
              status: 'error',
              errorKind: 'protocol_error',
              error: 'Tool registry is not initialized.',
            },
          ],
        };
      }

      const disabled = config.getDisabledTools();
      const tools: ServeWorkspaceToolStatus[] = registry
        .getAllToolNames()
        .flatMap((name) => {
          const tool = registry.getTool(name);
          if (tool && 'serverName' in tool) return [];
          return [
            {
              name,
              ...(tool
                ? {
                    displayName: tool.displayName,
                    description: tool.description,
                  }
                : {}),
              enabled: !disabled.has(name),
            },
          ];
        })
        .sort((left, right) => left.name.localeCompare(right.name));

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        acpChannelLive: true,
        tools,
      };
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err) ?? 'protocol_error';
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: true,
        acpChannelLive: true,
        tools: [],
        errors: [
          {
            kind: 'tools',
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
            errorKind,
          },
        ],
      };
    }
  }

  private sessionOrThrow(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found for id: ${sessionId}`,
      );
    }
    return session;
  }

  private async refreshLiveSessionMemoryInstructions(
    logContext: string,
  ): Promise<void> {
    const sessions = [...this.sessions.values()];
    if (sessions.length === 0) {
      return;
    }
    await Promise.all(
      sessions.map((session) =>
        refreshMemoryInstruction(session.getConfig(), {
          logContext: `${logContext} session ${session.getId()}`,
        }),
      ),
    );
  }

  private async buildSessionContextStatus(
    sessionId: string,
  ): Promise<SessionContextResult> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const recovery = await session.getRecoveryStatusForClient();
    const generatedUi = config.getBundledGeneratedUiStatus?.();
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: liveWorkspaceCwd(config),
      canAcceptBackgroundNotifications:
        config.getChatRecordingService() !== undefined,
      recovery,
      state: {
        _meta: {
          ...(generatedUi ? { generatedUi } : {}),
          contextSummaryCount: config
            .getChatRecordingService()
            ?.getContextSummaryCount?.(),
          authType: config.getAuthType(),
        },
        models: this.buildAvailableModels(config),
        modes: this.buildModesData(config),
        configOptions: this.buildConfigOptions(
          config,
          session.getDefaultReasoningConfig(),
        ),
      },
    };
  }

  private async buildSessionContextUsageStatus(
    sessionId: string,
    showDetails: boolean,
  ): Promise<ServeSessionContextUsageStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    let usage;
    try {
      usage = await collectContextData(config, showDetails);
    } catch (err) {
      console.warn('[context-usage] collectContextData failed:', err);
      usage = {
        type: 'context_usage' as const,
        modelName: config.getModel() || 'unknown',
        totalTokens: 0,
        contextWindowSize: 0,
        breakdown: {
          systemPrompt: 0,
          builtinTools: 0,
          mcpTools: 0,
          instructionFiles: 0,
          memoryFiles: 0,
          skills: 0,
          messages: 0,
          freeSpace: 0,
          autocompactBuffer: 0,
        },
        builtinTools: [] as Array<{ name: string; tokens: number }>,
        mcpTools: [] as Array<{ name: string; tokens: number }>,
        instructionFiles: [] as Array<{ path: string; tokens: number }>,
        memoryFiles: [] as Array<{ path: string; tokens: number }>,
        skills: [] as Array<{
          name: string;
          tokens: number;
          loaded?: boolean;
          bodyTokens?: number;
        }>,
        isEstimated: true,
        showDetails,
      };
    }
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: liveWorkspaceCwd(config),
      workspaceRoot: sessionWorkspaceRoot(config),
      usage: {
        modelName: usage.modelName,
        totalTokens: usage.totalTokens,
        contextWindowSize: usage.contextWindowSize,
        breakdown: usage.breakdown,
        builtinTools: usage.builtinTools,
        mcpTools: usage.mcpTools,
        instructionFiles: usage.instructionFiles,
        memoryFiles: usage.memoryFiles,
        skills: usage.skills,
        isEstimated: usage.isEstimated,
        showDetails: usage.showDetails,
      },
      formattedText: formatContextUsageText(usage as HistoryItemContextUsage),
    };
  }

  private async buildSessionSupportedCommandsStatus(
    sessionId: string,
  ): Promise<SessionSupportedCommandsResult> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const { availableCommands, availableSkills } =
      await session.buildAvailableCommandsSnapshot();
    const workflowsEnabled = this.canUseWorkflowControls(config);
    const canSaveWorkflow =
      workflowsEnabled &&
      config.isTrustedFolder() &&
      !this.config.getExecutionEnvironment?.() &&
      !config.getExecutionEnvironment?.() &&
      !this.config.getShellExecutionSandbox?.() &&
      !config.getShellExecutionSandbox?.();
    const savedWorkflows = workflowsEnabled
      ? (
          await listSavedWorkflows(config).catch((error: unknown) => {
            debugLogger.warn(
              'Saved workflow discovery failed while listing session commands:',
              error,
            );
            return [];
          })
        ).map(({ name, source }) => ({
          name,
          source,
        }))
      : [];
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      availableCommands:
        workflowsEnabled || !config.isWorkflowsEnabled()
          ? availableCommands
          : availableCommands.filter((command) => command.name !== 'workflows'),
      availableSkills: availableSkills ?? [],
      workflowsEnabled,
      workflowToolFeatures: {
        sourceRef: true,
        agentStepId: true,
        workflowStepId: true,
        runSavedArgs: true,
        runSavedBudget: true,
        saveCopy: canSaveWorkflow,
        captureRun: canSaveWorkflow,
        runScript: true,
        nameOnly: config.isWorkflowNameOnly?.() === true,
        retryHistorical: true,
      },
      savedWorkflows,
    };
  }

  private canUseWorkflowControls(config: Config): boolean {
    return (
      config.isWorkflowsEnabled() &&
      !config.getBareMode() &&
      (!config.getFolderTrustFeature() || config.getFolderTrust())
    );
  }

  private async buildSessionTasksStatus(
    sessionId: string,
    includeWorkflows = false,
    includeWorkflowHistory = true,
    includeMonitorEvents = false,
  ): Promise<ServeSessionTasksStatus> {
    const session = this.sessionOrThrow(sessionId);
    return buildSessionTasksStatusForAgent({
      sessionId,
      config: session.getConfig(),
      includeWorkflows,
      includeWorkflowHistory,
      includeMonitorEvents,
      recoverInterruptedWorkflows: () =>
        this.recoverInterruptedWorkflows(session),
      refreshWorkflowHistory: () => session.refreshWorkflowHistory(),
      getUnpersistedWorkflowHistory: () =>
        session.getUnpersistedWorkflowHistory(),
      getDeletedWorkflowRunIds: () => session.getDeletedWorkflowRunIds(),
    });
  }

  private async recoverInterruptedWorkflows(session: Session): Promise<void> {
    if (this.workflowRecoveryCompleted.has(session)) return;
    const config = session.getConfig();
    const directory = config.storage.getWorkflowRunsDir();
    const recovery =
      this.workflowRecoveryInFlight.get(directory) ??
      claimInterruptedWorkflowRuns(config).finally(() => {
        this.workflowRecoveryInFlight.delete(directory);
      });
    this.workflowRecoveryInFlight.set(directory, recovery);
    try {
      await recovery;
      this.workflowRecoveryCompleted.add(session);
    } catch (error) {
      debugLogger.debug(`Claiming interrupted workflow runs failed: ${error}`);
    }
  }

  private async buildSessionTaskRuntimeStatus(
    sessionId: string,
    taskId: string,
    options?: { tailBytes?: number },
  ): Promise<ServeSessionTaskRuntimeStatus> {
    const session = this.sessionOrThrow(sessionId);
    return await buildShellTaskRuntimeStatus(
      sessionId,
      session.getConfig(),
      taskId,
      options,
    );
  }

  private async buildSessionAgentsStatus(
    sessionId: string,
  ): Promise<ServeSessionAgentsStatus> {
    const session = this.sessionOrThrow(sessionId);
    const status = await buildSessionAgentsStatus(
      session.getConfig().getSessionId(),
      session.getConfig(),
    );
    return { ...status, sessionId };
  }

  private async buildSessionAgentTrace(
    sessionId: string,
    rootAgentId?: string,
  ): Promise<ServeSessionAgentTrace> {
    const session = this.sessionOrThrow(sessionId);
    const persistedSessionId = session.getConfig().getSessionId();
    const trace = await readAgentTrace(
      session.getConfig().storage.getProjectDir(),
      persistedSessionId,
      rootAgentId,
    );
    return { v: STATUS_SCHEMA_VERSION, sessionId, ...trace };
  }

  /**
   * Resolve one saved workflow for display. Fails closed to `workflow: null`
   * on every miss — unknown name, illegal name, unreadable file, or Workflow
   * controls unavailable — so the daemon never has to distinguish them and
   * cannot be used to probe the filesystem by name.
   */
  private async buildSessionSavedWorkflowStatus(
    sessionId: string,
    name: string,
  ): Promise<ServeSessionSavedWorkflowStatus> {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const envelope = (
      workflow: ServeSessionSavedWorkflowDetail | null,
    ): ServeSessionSavedWorkflowStatus => ({
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      name,
      workflow,
    });
    if (!this.canUseWorkflowControls(config)) return envelope(null);
    let resolved: Awaited<ReturnType<typeof resolveSavedWorkflowScript>>;
    try {
      resolved = await resolveSavedWorkflowScript(name, config);
    } catch {
      return envelope(null);
    }
    return envelope(buildSavedWorkflowDetail(sessionId, config, resolved));
  }

  private buildSessionLspStatus(sessionId: string): ServeSessionLspStatus {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const snapshot = config.getLspStatusSnapshot();
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: liveWorkspaceCwd(config),
      enabled: snapshot.enabled,
      configuredServers: snapshot.configuredServers,
      readyServers: snapshot.readyServers,
      failedServers: snapshot.failedServers,
      inProgressServers: snapshot.inProgressServers,
      notStartedServers: snapshot.notStartedServers,
      ...(snapshot.statusUnavailable ? { statusUnavailable: true } : {}),
      ...(snapshot.initializationError
        ? { initializationError: snapshot.initializationError }
        : {}),
      servers: snapshot.servers.map((server) => ({
        name: server.name,
        status: server.status,
        languages: server.languages,
        ...(server.transport ? { transport: server.transport } : {}),
        ...(server.command ? { command: server.command } : {}),
        ...(server.error ? { error: server.error } : {}),
      })),
    };
  }

  private buildSessionStatsStatus(sessionId: string): ServeSessionStatsStatus {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    const metrics = uiTelemetryService.getMetricsForSession(sessionId);
    const now = Date.now();
    const createdAt = session.getCreatedAt();

    const models: ServeSessionStatsStatus['models'] = {};
    // Per-instance subagent token totals (keyed by unique invocation id), so
    // repeated calls of the same agent type stay distinguishable. Output as a
    // structured array with readable type/name labels from sourceMeta.
    for (const [name, rawMetrics] of Object.entries(metrics.models)) {
      const statsModel = metrics.statsModels?.[name];
      const m = statsModel ?? rawMetrics;
      const generation = statsModel?.generation;
      models[name] = {
        api: { ...m.api },
        tokens: { ...m.tokens },
        ...(generation
          ? {
              generation: {
                timedRequests: generation.timedRequests,
                totalTtftMs: generation.totalTtftMs,
                totalGenerationDurationMs: generation.totalGenerationDurationMs,
                totalThroughputOutputTokens:
                  generation.totalThroughputOutputTokens,
                totalTimedGenerationDurationMs:
                  generation.totalTimedGenerationDurationMs,
                totalOutputSpeedTokens: generation.totalOutputSpeedTokens,
                totalOutputSpeedDurationMs:
                  generation.totalOutputSpeedDurationMs,
              },
            }
          : {}),
        ...(statsModel?.timingSamples?.length
          ? {
              timingSamples: statsModel.timingSamples.map((sample) => ({
                ...sample,
              })),
            }
          : {}),
        ...(statsModel?.failures
          ? {
              failures: {
                byKind: { ...statsModel.failures.byKind },
                recent: statsModel.failures.recent.map((failure) => ({
                  ...failure,
                })),
              },
            }
          : {}),
      };
    }
    const sources: ServeSessionStatsStatus['sources'] = [];
    for (const [id, source] of Object.entries(metrics.sourceMetrics ?? {})) {
      const meta = metrics.sourceMeta?.[id];
      sources.push({
        id,
        type: meta?.type ?? '',
        name: meta?.name ?? id,
        tokens: { ...source.tokens },
      });
    }
    sources.sort(
      (a, b) => b.tokens.total - a.tokens.total || a.id.localeCompare(b.id),
    );

    const byName: ServeSessionStatsStatus['tools']['byName'] = {};
    for (const [name, t] of Object.entries(metrics.tools.byName)) {
      byName[name] = {
        count: t.count,
        success: t.success,
        fail: t.fail,
        durationMs: t.durationMs,
        ...(t.timing ? { timing: { ...t.timing } } : {}),
        decisions: {
          accept: t.decisions.accept,
          reject: t.decisions.reject,
          modify: t.decisions.modify,
          auto_accept: t.decisions.auto_accept,
        },
      };
    }

    const skillMetrics = metrics.skills ?? {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    };
    const skillsByName: ServeSessionStatsStatus['skills']['byName'] = {};
    for (const [name, skill] of Object.entries(skillMetrics.byName)) {
      Object.defineProperty(skillsByName, name, {
        value: {
          count: skill.count,
          success: skill.success,
          fail: skill.fail,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd: liveWorkspaceCwd(config),
      sessionStartTimeMs: createdAt,
      durationMs: now - createdAt,
      promptCount: session.getTurnCount(),
      ...session.usageHistory?.snapshot(),
      models,
      sources,
      tools: {
        totalCalls: metrics.tools.totalCalls,
        totalSuccess: metrics.tools.totalSuccess,
        totalFail: metrics.tools.totalFail,
        totalDurationMs: metrics.tools.totalDurationMs,
        byName,
      },
      files: {
        totalLinesAdded: metrics.files.totalLinesAdded,
        totalLinesRemoved: metrics.files.totalLinesRemoved,
      },
      skills: {
        totalCalls: skillMetrics.totalCalls,
        totalSuccess: skillMetrics.totalSuccess,
        totalFail: skillMetrics.totalFail,
        byName: skillsByName,
      },
    };
  }

  private buildWorkspaceHooksStatus(
    config: Config,
    includeHealth = false,
  ): WorkspaceHooksResult {
    try {
      return buildWorkspaceHooksStatus(
        config,
        includeHealth,
        this.projectHooksApprovalCell(),
      );
    } catch (error) {
      let disabled = false;
      try {
        disabled = config.getDisableAllHooks();
      } catch {
        // config may be in a broken state; fall back to false
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: safeWorkspaceCwd(config),
        initialized: false,
        disabled,
        hooks: [],
        events: IDLE_HOOK_EVENTS,
        errors: [this.errorCell('hooks', error)],
      };
    }
  }

  /**
   * The pending project-hooks decision for daemon clients. Reads the stored
   * decision fresh so a cold ACP child (or one whose in-memory flag predates
   * a decision made elsewhere) reports the same truth the gate will apply.
   * Falls back to the raw workspace block when the trust gate withheld the
   * whole workspace scope; approving there does not bypass folder trust.
   */
  private projectHooksApprovalCell(): {
    pendingApproval?: boolean;
    pendingApprovalHooks?: string[];
    pendingApprovalHash?: string;
  } {
    try {
      // The prompt exists for hooks the gate actually withholds. A block
      // the execution accessor serves (stored approval, or explicit folder
      // trust) must not render a card claiming it stays disabled — and a
      // "keep disabled" click there would stop hooks that are running.
      if (
        this.config.isExplicitlyTrustedFolder() ||
        this.config.getProjectHooks() !== undefined
      ) {
        return {};
      }
      const approval =
        getProjectHooksForApproval(this.settings) ??
        getProjectHooksForApprovalFromRawWorkspace(this.settings);
      if (!approval || getProjectHooksApprovalState(approval) !== 'pending') {
        return {};
      }
      return {
        pendingApproval: true,
        pendingApprovalHooks: summarizeProjectHooks(
          approval.resolved,
          approval.hooks,
        ),
        pendingApprovalHash: hashProjectHooks(approval),
      };
    } catch {
      // A settings read failure must not take the whole status cell down.
      return {};
    }
  }

  private buildSessionHooksStatus(
    sessionId: string,
    includeHealth = false,
  ): SessionHooksResult {
    const session = this.sessionOrThrow(sessionId);
    const config = session.getConfig();
    try {
      return buildSessionHooksStatus(
        config,
        sessionId,
        serializeHookConfig,
        includeHealth,
      );
    } catch (error) {
      let disabled = false;
      try {
        disabled = config.getDisableAllHooks();
      } catch {
        // config may be in a broken state; fall back to false
      }
      return {
        v: STATUS_SCHEMA_VERSION,
        sessionId,
        workspaceCwd: safeWorkspaceCwd(config),
        disabled,
        hooks: [],
        errors: [this.errorCell('session_hooks', error)],
      };
    }
  }

  private buildWorkspaceExtensionsStatus(
    config: Config,
  ): WorkspaceExtensionsResult {
    try {
      return buildWorkspaceExtensionsStatus(config);
    } catch (error) {
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: safeWorkspaceCwd(config),
        initialized: false,
        extensions: [],
        errors: [this.errorCell('extensions', error)],
      };
    }
  }

  private runInSessionContext<T>(session: Session, fn: () => T): T {
    // Use the Config's session id spelling (not the lowercased lookup form
    // stored on the Session object) so the context matches the binding in
    // Session.ts and the debug log filename on disk.
    return sessionIdContext.run(session.getConfig().getSessionId(), fn);
  }

  private isSessionScopedExtMethod(method: string): boolean {
    return (
      method === PROMPT_CANCEL_METHOD ||
      method === MID_TURN_SEND_NOW_METHOD ||
      method === SKIP_RETRY_DELAY_EXT_METHOD ||
      method.startsWith('qwen/control/session/') ||
      method.startsWith('qwen/status/session/') ||
      method.startsWith('qwen/session/') ||
      method === 'deleteSession' ||
      method === 'renameSession' ||
      method === 'rewindSession' ||
      method === 'restoreSessionHistory'
    );
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      const rawSessionId = params['sessionId'];
      const normalizedParams =
        typeof rawSessionId === 'string'
          ? {
              ...params,
              sessionId: normalizeSessionIdForLookup(rawSessionId),
            }
          : params;
      if (
        (method === PREPARE_SHUTDOWN_EXT_METHOD ||
          method === SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted ||
          method === SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification ||
          method === SERVE_CONTROL_EXT_METHODS.sessionExternalRecord ||
          method ===
            SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered) &&
        this.privateParentState !== 'trusted'
      ) {
        throw RequestError.invalidParams(
          undefined,
          'This operation requires a trusted private ACP parent',
        );
      }
      if (method === PREPARE_SHUTDOWN_EXT_METHOD) {
        this.managedShuttingDown = true;
        this.shutdownPrepared = true;
        for (const owner of this.sessions.values()) {
          owner.shutdownPrepared = true;
          const registry = owner.getConfig().getBackgroundShellRegistry();
          registry.abortAll('daemon_shutdown');
        }
        return childResult(PREPARE_SHUTDOWN_EXT_METHOD, {});
      }
      const sessionId = normalizedParams['sessionId'];
      const session =
        typeof sessionId === 'string' && sessionId.length > 0
          ? this.sessions.get(sessionId)
          : undefined;
      if (
        typeof sessionId === 'string' &&
        sessionId.length > 0 &&
        this.isSessionScopedExtMethod(method) &&
        (session !== undefined || SESSION_ID_RE.test(sessionId))
      ) {
        return await sessionIdContext.run(
          session?.getConfig().getSessionId() ?? sessionId,
          () => this.extMethodInternal(method, normalizedParams),
        );
      }

      return await this.extMethodInternal(method, normalizedParams);
    } catch (error) {
      if (
        method === GENERATED_UI_STATE_GET_METHOD ||
        method === GENERATED_UI_STATE_SET_METHOD
      ) {
        if (!(error instanceof GeneratedUiStateError)) {
          debugLogger.error(
            '[ACP] Generated UI state ext-method error:',
            error,
          );
        }
        return childResult(method, {
          stateError:
            error instanceof GeneratedUiStateError
              ? { code: error.code, message: error.message }
              : {
                  code: 'state_unavailable',
                  message: 'View state operation failed',
                },
        });
      }
      if (Object.values<string>(SESSION_SOURCES_METHODS).includes(method)) {
        if (!(error instanceof SessionSourceError)) {
          debugLogger.error('[ACP] Session source ext-method error:', error);
        }
        return {
          sourceError:
            error instanceof SessionSourceError
              ? { code: error.code, message: error.message }
              : {
                  code: 'source_persistence_unavailable',
                  message: 'Session source operation failed',
                },
        };
      }
      const writerError = getSessionWriterError(error);
      if (writerError) {
        throw new RequestError(writerError.rpcCode, writerError.message, {
          errorKind: writerError.errorKind,
        });
      }
      throw error;
    }
  }

  private async extMethodInternal(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = params['sessionId'];
    const sessionConfig =
      typeof sessionId === 'string'
        ? this.sessions.get(sessionId)?.getConfig()
        : undefined;
    const guardedMethod =
      method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart &&
      params['purpose'] === 'btw'
        ? SERVE_CONTROL_EXT_METHODS.sessionBtw
        : method;
    if (
      (this.config.getExecutionEnvironment?.() ||
        sessionConfig?.getExecutionEnvironment?.()) &&
      !isSshWorkspaceExtMethodAllowed(guardedMethod)
    ) {
      throw RequestError.invalidParams(
        { errorKind: 'unsupported_operation' },
        'This operation is unavailable for SSH workspaces.',
      );
    }
    sandboxGuards.assertSandboxExtMethodAllowed(
      this.config,
      sessionConfig,
      guardedMethod,
    );
    if (
      typeof sessionId === 'string' &&
      HYDRATING_ACP_EXT_METHODS.has(method)
    ) {
      const targetSession =
        this.sessions.get(sessionId) ??
        this.sessions.get(normalizeSessionIdForLookup(sessionId));
      await targetSession?.hibernation?.ensureHydrated();
    }
    const requestedCwd =
      typeof params['cwd'] === 'string' ? params['cwd'] : undefined;
    const cwd = requestedCwd || process.cwd();
    const UUID_V4_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    switch (method) {
      case RESTRICTED_TURN_METHOD:
        return toolCeiling.runRestrictedTurn(
          params,
          this.isTrustedManagedParent() ? sessionConfig : undefined,
          (id) =>
            !this.activePromptCalls.has(id) &&
            this.sessions.get(id)?.isIdle() === true,
          (request, capture) => this.runPrompt(request, capture),
        );
      case TURN_SKILL_LEASE_METHOD: {
        const key = params['key'];
        if (
          this.privateParentState !== 'trusted' ||
          typeof key !== 'string' ||
          !UUID_V4_RE.test(key) ||
          typeof sessionId !== 'string' ||
          !sessionConfig
        )
          throw RequestError.invalidParams(
            undefined,
            'Invalid extension reservation',
          );
        if (params['action'] === 'release') {
          await this.turnSkillLeases.releaseQueued(sessionId, key);
        } else if (params['action'] === 'prepareExtensions') {
          const session = this.sessions.get(sessionId)!;
          if (!session.collectActiveWorkHolds().length)
            await this.turnSkillLeases.collect(sessionId);
          const extensionGeneration = params['expectedExtensionGeneration'];
          if (
            typeof extensionGeneration !== 'number' ||
            !Number.isSafeInteger(extensionGeneration) ||
            extensionGeneration < 0 ||
            params['expectedDigest'] !== undefined
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Invalid expected extension generation',
            );
          }
          let unavailable: TurnSkillLeaseResult | undefined;
          try {
            await this.turnSkillLeases.prepare(sessionId, key, async () => {
              try {
                const dispose = await sessionConfig
                  .getExtensionManager()
                  .acquireTurnExtensionLease(extensionGeneration);
                return { dispose };
              } catch (error) {
                unavailable =
                  error instanceof UnsupportedTurnExtensionComponentError
                    ? { unsupportedExtensionComponent: true }
                    : {};
                throw error;
              }
            });
            return childResult(TURN_SKILL_LEASE_METHOD, {
              extensionGeneration,
            });
          } catch (error) {
            if (unavailable)
              return childResult(TURN_SKILL_LEASE_METHOD, unavailable);
            throw error;
          }
        } else
          throw RequestError.invalidParams(
            undefined,
            'Invalid extension reservation action',
          );
        return {};
      }
      case SERVE_STATUS_EXT_METHODS.channelPing:
        return answerChannelPing(params);
      case PROMPT_CANCEL_METHOD: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        const targetedCalls = new Set(
          this.activePromptCalls.get(sessionId) ?? [],
        );
        if (targetedCalls.size === 0) {
          return childResult(PROMPT_CANCEL_METHOD, { cancelled: false });
        }
        const abortReason = getPromptCancelAbortReason(params['_meta']);
        targetedCalls.forEach((call) =>
          session.cancelPromptAdmission(call.controller, abortReason),
        );
        await Promise.all(Array.from(targetedCalls, (call) => call.settled));
        return childResult(PROMPT_CANCEL_METHOD, { cancelled: true });
      }
      case MID_TURN_SEND_NOW_METHOD: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        this.sessions.get(sessionId)?.sendMidTurnInputNow();
        return {};
      }
      case SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted: {
        const sessionId = readRequiredString(params['sessionId'], 'sessionId');
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Unknown session ${sessionId}`,
          );
        }
        const keys = params['attendanceKeys'];
        if (keys !== undefined && !isChannelAttendanceKeys(keys)) {
          throw RequestError.invalidParams(undefined, 'Invalid event IDs');
        }
        recordMcpEventAttendance(session.getConfig(), keys);
        return childResult(method, {});
      }
      case 'qwen/providers/list': {
        return {
          providers: ALL_PROVIDERS.map((provider) =>
            serializeProviderConfig(provider, this.settings),
          ),
        };
      }
      case 'qwen/providers/connect': {
        const providerId = readRequiredString(
          params['providerId'],
          'providerId',
        );
        const providerConfig = findProviderById(providerId);
        if (!providerConfig) {
          throw RequestError.invalidParams(
            undefined,
            `Unknown provider: ${providerId}`,
          );
        }

        const inputs = readProviderSetupInputs(
          providerConfig,
          params,
          (protocol, baseUrl, modelIds) =>
            resolveExistingProviderApiKey(
              providerConfig,
              this.settings,
              protocol,
              baseUrl,
              modelIds,
            ),
        );
        const persistScope = readProviderConnectScope(params['scope']);
        const plan = buildInstallPlan(
          providerConfig,
          inputs,
          getModelsForProviderProtocol(
            this.settings.merged.modelProviders,
            inputs.protocol ?? providerConfig.protocol,
            this.settings.merged.providerProtocol,
          ),
          {
            authType: this.settings.merged.security?.auth?.selectedType,
            id: this.settings.merged.model?.name,
            baseUrl: this.settings.merged.model?.baseUrl,
          },
        );
        const adapter = createLoadedSettingsAdapter(
          this.settings,
          persistScope,
        );
        await applyProviderInstallPlan(plan, {
          settings: adapter,
          reloadModelProviders: (modelProviders) => {
            this.config.reloadModelProvidersConfig(modelProviders);
            baseUrlLayers.syncHost(this);
          },
          syncAuthState: (authType, modelId, baseUrl) =>
            this.config.syncModelSelection(authType, modelId, baseUrl),
          refreshAuth: (authType) =>
            this.refreshAuthWithPersistedReasoning(
              this.config,
              this.settings,
              authType,
            ),
        });
        const effectiveModelId =
          (adapter.getValue('model.name') as string | undefined) ??
          plan.modelSelection?.modelId;
        const effectiveBaseUrl =
          (adapter.getValue('model.baseUrl') as string | undefined) ??
          plan.modelSelection?.baseUrl;
        return {
          success: true,
          providerId: providerConfig.id,
          providerLabel: providerConfig.label,
          authType: plan.authType,
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
        };
      }
      case 'qwen/skills/install': {
        await this.ensureBootstrapSkillManager(this.config);
        return installManagedSkill(this.config, params);
      }
      case 'qwen/skills/delete': {
        await this.ensureBootstrapSkillManager(this.config);
        return deleteManagedSkill(this.config, params);
      }
      case 'qwen/skills/setEnabled': {
        await this.ensureBootstrapSkillManager(this.config);
        return setManagedSkillEnabled(this.config, params, requestedCwd);
      }
      case 'qwen/settings/getMemory': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = loadRequestSettings(settingsCwd);
        this.adoptRequestSettings(settings, settingsCwd);
        return {
          settings: normalizeQwenMemorySettings(settings.merged.memory),
        };
      }
      case 'qwen/settings/setMemory': {
        const updates = toRecord(params['updates']);
        // Mutate a freshly loaded settings object and adopt it, mirroring the
        // other settings mutation handlers, instead of writing through the
        // possibly-stale cached `this.settings` and reading it back.
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = loadRequestSettings(settingsCwd);
        for (const key of QWEN_MEMORY_SETTING_KEYS) {
          if (updates[key] === undefined) continue;
          if (typeof updates[key] !== 'boolean') {
            throw RequestError.invalidParams(
              undefined,
              `Invalid memory setting '${key}': expected boolean`,
            );
          }
          settings.setValue(SettingScope.User, `memory.${key}`, updates[key]);
        }
        this.adoptRequestSettings(settings, settingsCwd);
        return {
          settings: normalizeQwenMemorySettings(settings.merged.memory),
        };
      }
      case 'qwen/settings/getPath': {
        return { path: this.settings.user.path };
      }
      case 'qwen/settings/getMemoryPaths': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const sessionConfig =
          !requestedCwd && typeof params['sessionId'] === 'string'
            ? this.sessions.get(params['sessionId'])?.getConfig()
            : undefined;
        const memoryConfig =
          sessionConfig ??
          (this.isTrustedManagedParent() &&
          process.env[QWEN_CODE_SERVE_ENV] === '1'
            ? this.config
            : undefined);
        const projectRoot =
          !this.isTrustedManagedParent() &&
          typeof params['projectRoot'] === 'string'
            ? params['projectRoot']
            : settingsCwd;
        return {
          paths: await this.runWithPinnedRuntimeBaseDirForRequest(
            settingsCwd,
            () =>
              resolveQwenMemoryPaths({
                cwd: settingsCwd,
                autoMemoryDir:
                  memoryConfig?.getProjectAutoMemoryRoot?.() ??
                  getAutoMemoryRoot(
                    memoryConfig?.getProjectRoot() ?? projectRoot,
                  ),
              }),
          ),
        };
      }
      case SERVE_STATUS_EXT_METHODS.workspaceMcp:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceMcp,
          await this.buildManagedWorkspaceMcpStatus(),
        );
      case SERVE_STATUS_EXT_METHODS.workspaceMcpTools: {
        const serverName = serverNameOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
          this.buildWorkspaceMcpToolsStatus(
            this.getWorkspaceMcpConfig(serverName),
            serverName,
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.workspaceMcpResources: {
        const serverName = serverNameOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
          this.buildWorkspaceMcpResourcesStatus(
            this.getWorkspaceMcpConfig(serverName),
            serverName,
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.workspaceSkills:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceSkills,
          await this.buildWorkspaceSkillsStatus(
            this.config,
            this.workspaceSettings,
          ),
        );
      case SERVE_STATUS_EXT_METHODS.workspaceTools:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceTools,
          this.buildWorkspaceToolsStatus(this.config),
        );
      case SERVE_STATUS_EXT_METHODS.workspaceProviders:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceProviders,
          this.buildWorkspaceProvidersStatus(
            this.config,
            params['workspaceModelPreferences'] === true,
          ),
        );
      case SERVE_STATUS_EXT_METHODS.workspacePreflight:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspacePreflight,
          await this.buildAcpPreflightCells(this.config),
        );
      case SERVE_STATUS_EXT_METHODS.workspaceResource: {
        // Process-wide rss/cpu of this ACP child, for the Daemon Status
        // child-resource chart. cpuPercent is a delta since the previous poll
        // (mirrors the daemon's own self-sampler), normalized by core count and
        // clamped to [0,100].
        const now = Date.now();
        let cpu: NodeJS.CpuUsage | null = null;
        try {
          cpu = process.cpuUsage();
        } catch {
          /* keep prev baseline on failure → this window reads 0, and the next
             successful poll still measures a correct delta window */
        }
        // Shared delta math: returns 0 when either sample is null (init-time or
        // read failure) or the window is non-positive, so no phantom spike.
        const cpuPercent = computeCpuPercent(
          this.prevChildCpu,
          cpu,
          now - this.prevChildCpuAt,
          this.childCpuCoreCount,
        );
        // Advance the baseline ONLY on a successful read (this also seeds it
        // after an init-time null). Advancing prevAt after a throw would pair a
        // full since-last-success cpuUs with a short since-last-failure
        // elapsedMs on the next poll → a ~2x phantom spike.
        if (cpu) {
          this.prevChildCpu = cpu;
          this.prevChildCpuAt = now;
        }
        // Guard memoryUsage too (same restricted-container risk as cpuUsage): on
        // failure report 0 rss but keep the already-computed cpuPercent rather
        // than throwing the whole handler.
        let rssBytes = 0;
        try {
          rssBytes = process.memoryUsage().rss;
        } catch {
          /* restricted container — report 0 rss */
        }
        // Spread rather than always-present fields: a child without the probe
        // (no daemon marker) omits them entirely, so the daemon can tell "not
        // measured" from a measured zero. Reporting 0 here would read as "this
        // child needs no heap", which is the one wrong answer. The probe
        // itself returns undefined until its first successful read, so a child
        // whose every V8 call throws (restricted container) omits heap the
        // same way instead of publishing a zeroed, coverage-complete report.
        const childHeap = this.childHeapProbe?.snapshot();
        return childResult(SERVE_STATUS_EXT_METHODS.workspaceResource, {
          rssBytes,
          cpuPercent,
          ...(childHeap ? { heap: childHeap } : {}),
          ...(this.childHeapProbe
            ? {
                shellRoots: sampleShellRoots((id) =>
                  this.sessions.get(id)?.getConfig(),
                ),
              }
            : {}),
        });
      }
      case SERVE_STATUS_EXT_METHODS.sessionContext: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionContext,
          await this.buildSessionContextStatus(sessionId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionContextUsage: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionContextUsage,
          await this.buildSessionContextUsageStatus(
            sessionId,
            params['detail'] === true,
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionSupportedCommands: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
          await this.buildSessionSupportedCommandsStatus(sessionId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionTasks: {
        const sessionId = sessionIdOf(params);
        const session = this.sessionOrThrow(sessionId);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionTasks,
          await this.buildSessionTasksStatus(
            sessionId,
            params['includeWorkflows'] === true &&
              this.canUseWorkflowControls(session.getConfig()),
            params['includeWorkflowHistory'] !== false,
            params['includeMonitorEvents'] === true,
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionTaskRuntime: {
        const sessionId = params['sessionId'];
        const taskId = params['taskId'];
        const tailBytes = params['tailBytes'];
        if (
          typeof sessionId !== 'string' ||
          sessionId.length === 0 ||
          typeof taskId !== 'string' ||
          taskId.length === 0
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId/taskId',
          );
        }
        if (
          tailBytes !== undefined &&
          (typeof tailBytes !== 'number' ||
            !Number.isSafeInteger(tailBytes) ||
            tailBytes <= 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            '`tailBytes` must be a positive integer',
          );
        }
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
          await this.buildSessionTaskRuntimeStatus(
            sessionId,
            taskId,
            tailBytes !== undefined ? { tailBytes } : undefined,
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionAgents: {
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionAgents,
          await this.buildSessionAgentsStatus(sessionIdOf(params)),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionTeam: {
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionTeam,
          await handleSessionTeamStatusExtMethod(
            params,
            (id) => this.sessionOrThrow(id),
            (id) => this.activePromptCalls.has(id),
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionAgentTrace: {
        const sessionId = params['sessionId'];
        const rootAgentId = params['rootAgentId'];
        if (
          typeof sessionId !== 'string' ||
          sessionId.length === 0 ||
          (rootAgentId !== undefined &&
            (typeof rootAgentId !== 'string' ||
              rootAgentId.length === 0 ||
              rootAgentId.length > 500))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid sessionId or rootAgentId',
          );
        }
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionAgentTrace,
          await this.buildSessionAgentTrace(sessionId, rootAgentId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionLspStatus: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionLspStatus,
          this.buildSessionLspStatus(sessionId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionResources: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionResources,
          await this.buildSessionResourcesStatus(sessionId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow: {
        const sessionId = sessionIdOf(params);
        const name = params['name'];
        if (typeof name !== 'string' || name.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing name',
          );
        }
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
          await this.buildSessionSavedWorkflowStatus(sessionId, name),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionTranscript: {
        const {
          sessionId,
          cursor: rawCursor,
          atRecordId: rawAtRecordId,
          snapshot: rawSnapshot,
          beforeRecordId: rawBeforeRecordId,
          direction: rawDirection,
          limit: rawLimit,
          flushOnly: rawFlushOnly,
        } = parseSessionTranscriptParams(params, SESSION_ID_RE);

        try {
          if (rawFlushOnly) {
            await this.sessions
              .get(sessionId)
              ?.getConfig()
              .getChatRecordingService()
              ?.flush();
            return childResult(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
              v: 1,
              sessionId,
              events: [],
              hasMore: false,
            });
          }
          const readTranscriptPage = async (settings: LoadedSettings) => {
            if (rawDirection === 'backward') {
              await this.sessions
                .get(sessionId)
                ?.getConfig()
                .getChatRecordingService()
                ?.flush();
            }
            const reader = new SessionTranscriptReader(cwd);
            const activePromptBeforeRead =
              this.activePromptCalls.has(sessionId);
            const page = await reader.readPage(sessionId, {
              ...(typeof rawCursor === 'string' ? { cursor: rawCursor } : {}),
              ...(typeof rawBeforeRecordId === 'string'
                ? { beforeRecordId: rawBeforeRecordId }
                : {}),
              ...(typeof rawAtRecordId === 'string'
                ? { atRecordId: rawAtRecordId }
                : {}),
              ...(typeof rawSnapshot === 'string'
                ? { snapshot: rawSnapshot }
                : {}),
              ...(rawDirection === 'backward'
                ? { direction: rawDirection }
                : {}),
              ...(typeof rawLimit === 'number' ? { limit: rawLimit } : {}),
              maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
            });
            const config = await this.getTranscriptReplayConfig(cwd, settings);
            const replay = await replayTranscriptRecordPage({
              sessionId,
              page,
              config,
              finalizeDangling:
                !activePromptBeforeRead &&
                !this.activePromptCalls.has(sessionId),
              encodeCursor: (state) =>
                encodeSessionTranscriptCursor(state, cwd),
              logger: debugLogger,
            });
            return childResult(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
              v: 1,
              sessionId,
              events: replay.updates.map(
                (data) => ({ v: 1, type: 'session_update', data }) as const,
              ),
              ...(replay.nextCursor !== undefined
                ? { nextCursor: replay.nextCursor }
                : {}),
              hasMore: replay.hasMore,
              startTime: replay.startTime,
              lastUpdated: replay.lastUpdated,
              ...(replay.replayError !== undefined
                ? { partial: true, replayError: replay.replayError }
                : {}),
              ...(page.targetRecordId
                ? { targetRecordId: page.targetRecordId }
                : {}),
              ...(page.hasOlder !== undefined
                ? { hasOlder: page.hasOlder }
                : {}),
            });
          };
          return await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            readTranscriptPage,
          );
        } catch (error) {
          if (
            error instanceof InvalidSessionTranscriptCursorError ||
            error instanceof InvalidSessionTranscriptTurnAnchorError ||
            error instanceof RangeError
          ) {
            throw new RequestError(
              -32602,
              error instanceof Error ? error.message : 'Invalid transcript',
              {
                errorKind:
                  error instanceof InvalidSessionTranscriptCursorError
                    ? 'invalid_transcript_cursor'
                    : error instanceof InvalidSessionTranscriptTurnAnchorError
                      ? 'invalid_turn_anchor'
                      : 'invalid_transcript_limit',
              },
            );
          }
          if (error instanceof SessionTranscriptSnapshotUnavailableError) {
            throw new RequestError(-32010, error.message, {
              errorKind: 'transcript_snapshot_unavailable',
              sessionId,
            });
          }
          if (error instanceof SessionTranscriptTooLargeError) {
            throw new RequestError(-32011, error.message, {
              errorKind: 'transcript_too_large',
              sessionId,
              snapshotSize: error.snapshotSize,
              maxBytes: error.maxBytes,
              ...(error.dimension !== 'snapshot'
                ? { dimension: error.dimension }
                : {}),
              ...(error.measuredBytes !== undefined
                ? { measuredBytes: error.measuredBytes }
                : {}),
              ...(error.retryable !== undefined
                ? { retryable: error.retryable }
                : {}),
            });
          }
          if (error instanceof SessionTranscriptPageTooLargeError) {
            throw new RequestError(-32012, error.message, {
              errorKind: 'transcript_page_too_large',
              sessionId,
              pageBytes: error.pageBytes,
              maxBytes: error.maxBytes,
            });
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (
              typeof rawCursor === 'string' ||
              typeof rawSnapshot === 'string'
            ) {
              throw new RequestError(
                -32010,
                `Transcript snapshot is unavailable for session ${sessionId}`,
                {
                  errorKind: 'transcript_snapshot_unavailable',
                  sessionId,
                },
              );
            }
            throw RequestError.resourceNotFound(`session:${sessionId}`);
          }
          throw error;
        }
      }
      case SERVE_STATUS_EXT_METHODS.sessionTurnIndex: {
        const sessionId = sessionIdOf(params, SESSION_ID_RE);
        const rawSnapshot = params['snapshot'];
        if (
          rawSnapshot !== undefined &&
          (typeof rawSnapshot !== 'string' || rawSnapshot.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript snapshot',
          );
        }
        const rawStart = params['start'];
        if (
          rawStart !== undefined &&
          (!Number.isSafeInteger(rawStart) ||
            (rawStart as number) < 0 ||
            rawSnapshot === undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript turn index start',
          );
        }
        const rawLimit = params['limit'];
        if (
          rawLimit !== undefined &&
          (!Number.isSafeInteger(rawLimit) ||
            (rawLimit as number) < 1 ||
            (rawLimit as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid transcript limit',
          );
        }

        try {
          const readTurnIndexPage = async () => {
            if (rawSnapshot === undefined) {
              await this.sessions
                .get(sessionId)
                ?.getConfig()
                .getChatRecordingService()
                ?.flush();
            }
            return childResult(
              SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
              await new SessionTranscriptReader(cwd).readTurnIndexPage(
                sessionId,
                {
                  ...(typeof rawSnapshot === 'string'
                    ? { snapshot: rawSnapshot }
                    : {}),
                  ...(typeof rawStart === 'number' ? { start: rawStart } : {}),
                  ...(typeof rawLimit === 'number' ? { limit: rawLimit } : {}),
                },
              ),
            );
          };
          return await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            readTurnIndexPage,
          );
        } catch (error) {
          if (
            error instanceof InvalidSessionTranscriptCursorError ||
            error instanceof RangeError
          ) {
            throw new RequestError(-32602, error.message, {
              errorKind:
                error instanceof InvalidSessionTranscriptCursorError
                  ? 'invalid_transcript_cursor'
                  : 'invalid_transcript_limit',
            });
          }
          if (error instanceof SessionTranscriptSnapshotUnavailableError) {
            throw new RequestError(-32010, error.message, {
              errorKind: 'transcript_snapshot_unavailable',
              sessionId,
            });
          }
          if (error instanceof SessionTranscriptTooLargeError) {
            throw new RequestError(-32011, error.message, {
              errorKind: 'transcript_too_large',
              sessionId,
              snapshotSize: error.snapshotSize,
              maxBytes: error.maxBytes,
              ...(error.dimension !== 'snapshot'
                ? { dimension: error.dimension }
                : {}),
              ...(error.measuredBytes !== undefined
                ? { measuredBytes: error.measuredBytes }
                : {}),
              ...(error.retryable !== undefined
                ? { retryable: error.retryable }
                : {}),
            });
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (typeof rawSnapshot === 'string') {
              throw new RequestError(
                -32010,
                `Transcript snapshot is unavailable for session ${sessionId}`,
                {
                  errorKind: 'transcript_snapshot_unavailable',
                  sessionId,
                },
              );
            }
            throw RequestError.resourceNotFound(`session:${sessionId}`);
          }
          throw error;
        }
      }
      case SERVE_STATUS_EXT_METHODS.sessionStats: {
        const sessionId = sessionIdOf(params);
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionStats,
          this.buildSessionStatsStatus(sessionId),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionMessageGroups: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId))
          throw RequestError.invalidParams(undefined, 'Invalid sessionId');
        const session = this.sessions.get(sessionId);
        if (!session)
          throw RequestError.resourceNotFound(`session:${sessionId}`);
        if (this.hostExecutionEngine === 'managed')
          throw new RequestError(
            -32602,
            'Message deletion is unavailable for Managed sessions',
            { errorKind: 'session_message_deletion_unsupported' },
          );
        const recording = session.getConfig().getChatRecordingService();
        if (!recording?.supportsMessageGroupDeletion())
          throw new RequestError(-32602, 'History recording is unavailable', {
            errorKind: 'session_message_deletion_unsupported',
          });
        return await this.runExclusiveHistoryMutation(sessionId, async () =>
          childResult(
            SERVE_STATUS_EXT_METHODS.sessionMessageGroups,
            await recording.getMessageGroups(),
          ),
        );
      }
      case SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots: {
        const sessionId = sessionIdOf(params, SESSION_ID_RE);
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        const fhs = session.getConfig().getFileHistoryService();
        const snapshots = fhs.getSnapshots();
        const prefix = sessionId + '########';
        const results = await Promise.all(
          snapshots
            .map((s, idx) => ({ s, idx }))
            .filter(
              ({ s }) =>
                s.promptId.startsWith(prefix) &&
                /^\d+$/.test(s.promptId.slice(prefix.length)),
            )
            .filter(({ s }) => session.getRewindCutPoint(s.promptId) >= 0)
            .map(async ({ s, idx }) => {
              const stats = await fhs.getDiffStats(s.promptId);
              const daemonPromptId = session.getRewindDaemonPromptId(
                s.promptId,
              );
              return {
                promptId: s.promptId,
                ...(daemonPromptId ? { daemonPromptId } : {}),
                turnIndex: idx,
                timestamp: s.timestamp.toISOString(),
                diffStats: {
                  filesChanged: stats?.filesChanged?.length ?? 0,
                  insertions: stats?.insertions ?? 0,
                  deletions: stats?.deletions ?? 0,
                },
              };
            }),
        );
        return childResult(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots, {
          snapshots: results,
        });
      }
      case SERVE_STATUS_EXT_METHODS.workspaceHooks:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceHooks,
          this.buildWorkspaceHooksStatus(
            this.config,
            params['includeHealth'] === true,
          ),
        );
      case SERVE_CONTROL_EXT_METHODS.projectHooksApprove: {
        // Dedicated approval route, NOT session/request_permission: permission
        // requests are auto-answered by automation clients, a trust decision
        // must be an explicit user act. The daemon already persisted the
        // hash-bound decision for the exact block the user reviewed; this
        // child only applies it, and only to the block the daemon persisted:
        // a workspace file that changed since the decision keeps its
        // in-memory hooks pending instead of running a block nobody
        // reviewed.
        const decision = params['decision'];
        if (decision !== 'approve' && decision !== 'reject') {
          throw RequestError.invalidParams(
            undefined,
            'decision must be approve or reject.',
          );
        }
        const decisionHash = params['hash'];
        if (decisionHash !== undefined && typeof decisionHash !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'hash must be the hash string from the approval status.',
          );
        }
        // Apply to every live config, not just the bootstrap one: each
        // session holds its own Config and the registry reads its flags.
        // Scope by the admission-bound workspace root, not the live cwd:
        // session/cd moves getTargetDir() into subdirectories (or out of
        // the workspace), and the decision belongs to the workspace the
        // daemon recorded it for.
        const decisionRoot = normalizeProjectRoot(cwd);
        const configs = new Set(
          [
            this.config,
            ...this.initializingHookConfigs,
            ...this.getActiveSessions().map((session) => session.getConfig()),
          ].filter(
            (config) =>
              normalizeProjectRoot(sessionWorkspaceRoot(config)) ===
              decisionRoot,
          ),
        );
        this.hooksReloadRevision += 1;
        await applyProjectHooksDecision(configs, decision, decisionHash);
        return childResult(SERVE_CONTROL_EXT_METHODS.projectHooksApprove, {
          decision,
          reloaded: true,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceHooksReload:
        this.hooksReloadRevision += 1;
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
          await reloadHooks(
            this.settings,
            this.config,
            this.sessions,
            cwd,
            this.initializingHookConfigs,
          ),
        );
      case SERVE_CONTROL_EXT_METHODS.compiledIndexReload:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
          reloadCompiledIndex(
            this.workspaceSessionCache,
            this.config,
            this.settings,
            params,
          ),
        );
      case SERVE_STATUS_EXT_METHODS.sessionHooks:
        return childResult(
          SERVE_STATUS_EXT_METHODS.sessionHooks,
          this.buildSessionHooksStatus(
            sessionIdOf(params),
            params['includeHealth'] === true,
          ),
        );
      case SERVE_STATUS_EXT_METHODS.workspaceExtensions:
        return childResult(
          SERVE_STATUS_EXT_METHODS.workspaceExtensions,
          this.buildWorkspaceExtensionsStatus(this.config),
        );
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan: {
        if (
          !this.config.isManagedMemoryAvailable() ||
          !this.config.isTrustedFolder()
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed memory import is unavailable.',
          );
        }
        const proposal = await proposeMemoryImport(
          this.config,
          params as unknown as MemoryImportModelInput,
          AbortSignal.timeout(120_000),
        );
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan,
          proposal,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceChange: {
        const revision = params['revision'];
        const kind = params['kind'];
        if (
          params['v'] !== 1 ||
          typeof revision !== 'number' ||
          !Number.isSafeInteger(revision) ||
          typeof kind !== 'string'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid workspace change',
          );
        }
        const acknowledgement = { v: 1, revision, acknowledged: true } as const;
        const changeCwd =
          typeof params['cwd'] === 'string' ? params['cwd'] : cwd;
        this.workspaceChangeInFlight += 1;
        try {
          // A tightening change asks a turn that cannot be revalidated to
          // cancel, so the idle-only reload paths below reach it.
          // A passive loop wakeup also counts as non-idle. With no turn to
          // cancel, allSettled absorbs the rejection and the wakeup stays armed.
          if (
            params['tightening'] === true &&
            params['subscriptionSignedOut'] !== true
          ) {
            await Promise.allSettled(
              [...this.sessions.values()]
                .filter((session) => !session.isIdle())
                .map((session) => session.cancelPendingPrompt()),
            );
          }
          switch (kind) {
            case 'permissions': {
              // Diff the layer being edited: another scope in this process, or
              // another workspace's settings, can carry the same rule. The
              // live sync compares each target's remaining effective rules.
              const scope =
                params['scope'] === 'user'
                  ? SettingScope.User
                  : SettingScope.Workspace;
              const before = readPermissionRuleSet(
                this.settings.forScope(scope).settings,
              );
              if (
                !this.settings.reloadScopesFromDiskAtomically([
                  SettingScope.User,
                  SettingScope.Workspace,
                ])
              ) {
                throw new Error(
                  'The permission rules could not be reloaded for a workspace change.',
                );
              }
              this.syncLivePermissionManagers(
                before,
                readPermissionRuleSet(this.settings.forScope(scope).settings),
                scope,
                changeCwd,
                true,
              );
              break;
            }
            case 'settings': {
              const reloaded = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceReload,
                { cwd: changeCwd },
              );
              // A tightening change that skipped a live session has not
              // reached it: acknowledge nothing, so the Bridge keeps the
              // channel quarantined instead of lifting the fence.
              const skipped = reloaded['sessionsSkipped'];
              if (
                params['tightening'] === true &&
                Array.isArray(skipped) &&
                skipped.length > 0
              ) {
                throw new Error(
                  `The settings change did not reach ${skipped.length} live session(s).`,
                );
              }
              break;
            }
            case 'sessionWorkflow':
              await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                { cwd: changeCwd, enabled: params['enabled'] === true },
              );
              break;
            case 'modelProviders': {
              const result = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
                {
                  cwd: changeCwd,
                  ...(params['subscriptionSignedOut'] === true
                    ? { subscriptionSignedOut: true }
                    : {}),
                },
              );
              if (
                params['subscriptionSignedOut'] === true &&
                Number(result['configsFailed']) > 0
              ) {
                throw new Error(
                  'Subscription logout did not reach every connection.',
                );
              }
              break;
            }
            case 'skills': {
              const result = await this.extMethodInternal(
                SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
                {
                  cwd: changeCwd,
                  reason: params['reason'] ?? 'all',
                  ...(params['includeUserSettings'] !== undefined
                    ? { includeUserSettings: params['includeUserSettings'] }
                    : {}),
                },
              );
              return childResult(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
                ...result,
                ...acknowledgement,
              });
            }
            default:
              return childResult(
                SERVE_CONTROL_EXT_METHODS.workspaceChange,
                await applyRuntimeChange(params, this.getActiveSessions(), {
                  trustedParent: this.privateParentState === 'trusted',
                  getLiveMcpConfigs: this.getLiveMcpConfigs.bind(this),
                  workspaceConfig: this.config,
                }),
              );
          }
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceChange,
            acknowledgement,
          );
        } finally {
          this.workspaceChangeInFlight -= 1;
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
          {
            available:
              !(
                this.managedToolInvocationGuard &&
                this.externalToolGuardProviderAttached
              ) && this.config.isManagedMemoryAvailable(),
          },
        );
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember: {
        this.rejectUnsupportedGuardedHiddenAgent(
          'agent-backed workspace memory remember',
        );
        const content = params['content'];
        if (typeof content !== 'string' || !content.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing content',
          );
        }
        if (Buffer.byteLength(content, 'utf8') > MAX_REMEMBER_CONTENT_BYTES) {
          throw RequestError.invalidParams(
            undefined,
            'Content exceeds maximum size',
          );
        }
        const rawContextMode = params['contextMode'] ?? 'workspace';
        if (rawContextMode !== 'workspace' && rawContextMode !== 'clean') {
          throw RequestError.invalidParams(undefined, 'Invalid contextMode');
        }
        const contextMode: WorkspaceRememberContextMode = rawContextMode;
        const rawScope = params['scope'];
        if (
          rawScope !== undefined &&
          rawScope !== 'project' &&
          rawScope !== 'user'
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid scope');
        }
        if (!this.config.isManagedMemoryAvailable()) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const result = await runManagedRememberByAgent({
            config: this.config,
            projectRoot,
            content: content.trim(),
            contextMode,
            ...(rawScope ? { scope: rawScope } : {}),
            abortSignal: childSignal,
          });
          if (result.filesTouched.length > 0) {
            await this.refreshLiveSessionMemoryInstructions(
              'workspace memory remember',
            );
          }
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
            result,
          );
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'remember_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'remember_timeout';
            debugLogger.error('Workspace memory remember timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory remember timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory remember failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory remember failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget: {
        const query = params['query'];
        if (typeof query !== 'string' || !query.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing query',
          );
        }
        const trimmedQuery = query.trim();
        if (
          Buffer.byteLength(trimmedQuery, 'utf8') > MAX_REMEMBER_CONTENT_BYTES
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Query exceeds maximum size',
          );
        }
        const rawScope = params['scope'];
        if (
          rawScope !== undefined &&
          rawScope !== 'project' &&
          rawScope !== 'user'
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid scope');
        }
        if (
          this.config.getBareMode() ||
          this.config.getShellExecutionSandbox() ||
          (this.managedToolInvocationGuard &&
            this.externalToolGuardProviderAttached)
        ) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const hiddenConfig = createHiddenWorkspaceMemoryConfig(this.config);
          const result = await this.config
            .getMemoryManager()
            .forget(projectRoot, trimmedQuery, {
              config: hiddenConfig,
              abortSignal: childSignal,
              ...(rawScope ? { scope: rawScope } : {}),
            });
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
            summary:
              result.systemMessage ??
              formatWorkspaceMemoryForgetSummary(result.removedEntries.length),
            removedEntries: result.removedEntries,
            touchedTopics: result.touchedTopics,
            touchedScopes: result.touchedScopes,
          });
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'forget_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'forget_timeout';
            debugLogger.error('Workspace memory forget timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory forget timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory forget failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory forget failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream: {
        this.rejectUnsupportedGuardedHiddenAgent(
          'agent-backed workspace memory dream',
        );
        if (!this.config.isManagedMemoryAvailable()) {
          throw new RequestError(
            -32009,
            'Managed memory is unavailable for this daemon workspace',
            { errorKind: 'managed_memory_unavailable' },
          );
        }

        const childSignal = AbortSignal.timeout(
          WORKSPACE_MEMORY_REMEMBER_CHILD_TIMEOUT_MS,
        );
        let projectRoot = '<unknown>';
        try {
          projectRoot = this.config.getProjectRoot();
          const result = await runManagedAutoMemoryDream(
            projectRoot,
            new Date(),
            createHiddenWorkspaceMemoryConfig(this.config),
            childSignal,
            {
              trigger: 'manual',
              recordMetadata: true,
              suppressChatRecording: true,
            },
          );
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {
            summary: result.systemMessage,
            touchedTopics: result.touchedTopics,
            dedupedEntries: result.dedupedEntries,
          });
        } catch (err) {
          if (err instanceof RequestError) {
            throw err;
          }
          const diagnostics = workspaceMemoryFailureDiagnostics(
            err,
            logWorkspaceMemoryExtractionError,
          );
          const code = workspaceMemoryFailureCode(
            err,
            'dream_failed',
            logWorkspaceMemoryExtractionError,
          );
          if (childSignal.aborted) {
            const timeoutCode = 'dream_timeout';
            debugLogger.error('Workspace memory dream timed out:', {
              projectRoot,
              code: timeoutCode,
              details: diagnostics.debugDetails,
              ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
            });
            throw new RequestError(
              -32099,
              'Workspace memory dream timed out',
              workspaceMemoryErrorData(timeoutCode, diagnostics),
            );
          }
          debugLogger.error('Workspace memory dream failed:', {
            projectRoot,
            code,
            details: diagnostics.debugDetails,
            ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
          });
          if (shouldSuppressRememberErrorDetails(code)) {
            throw new RequestError(
              -32009,
              'Managed memory is unavailable for this daemon workspace',
              { errorKind: 'managed_memory_unavailable' },
            );
          }
          throw new RequestError(
            -32099,
            'Workspace memory dream failed',
            workspaceMemoryErrorData(code, diagnostics),
          );
        }
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart: {
        // Single-server MCP restart with budget pre-check. Soft skips
        // return structured 200 responses; hard errors propagate as
        // JSON-RPC errors. Pool-mode routing when available.
        const serverName = serverNameOf(params);
        const config = this.getWorkspaceMcpConfig(serverName);
        // Optional `entryIndex` selector for pool-mode targeted restarts.
        let entryIndex: number | undefined;
        const rawEntryIndex = params['entryIndex'];
        if (rawEntryIndex !== undefined && rawEntryIndex !== '*') {
          if (
            typeof rawEntryIndex !== 'number' ||
            !Number.isInteger(rawEntryIndex) ||
            rawEntryIndex < 0
          ) {
            throw RequestError.invalidParams(
              undefined,
              'entryIndex must be a non-negative integer or "*"',
            );
          }
          entryIndex = rawEntryIndex;
        }
        const servers = config.getMcpServers() ?? {};
        if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
          // Structured payload so the bridge can map to a typed
          // `McpServerNotFoundError` and HTTP 404.
          throw new RequestError(
            -32004,
            `MCP server not configured: ${JSON.stringify(serverName)}`,
            { errorKind: 'mcp_server_not_found', serverName },
          );
        }
        if (config.isMcpServerDisabled(serverName)) {
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'disabled',
          });
        }
        const server = servers[serverName]!;
        let requiresAuth = mcpServerRequiresOAuth.get(serverName) === true;
        if (!requiresAuth && server.oauth?.enabled === true) {
          try {
            requiresAuth =
              (await new MCPOAuthTokenStorage().getCredentials(serverName)) ===
              null;
          } catch {
            // A token-storage read failure is not proof that authentication is
            // required; let reconnect surface the underlying connection error.
          }
        }
        if (
          requiresAuth &&
          this.getMcpServerStatus(config, serverName) !==
            MCPServerStatus.CONNECTED
        ) {
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'authentication_required',
          });
        }
        const manager = config.getToolRegistry()?.getMcpClientManager();
        if (!manager) {
          throw RequestError.internalError(
            undefined,
            'McpClientManager unavailable on this Config',
          );
        }
        if (manager.isServerDiscovering(serverName)) {
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'in_flight',
          });
        }
        const accounting = manager.getMcpClientAccounting();
        const budget = manager.getMcpClientBudget();
        const mode = manager.getMcpBudgetMode();
        // Check `reservedSlots.length` (not `total`) to mirror the
        // manager's enforce-mode capacity policy.
        if (
          mode === 'enforce' &&
          budget !== undefined &&
          !accounting.reservedSlots.includes(serverName) &&
          accounting.reservedSlots.length >= budget
        ) {
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName,
            restarted: false,
            skipped: true,
            reason: 'budget_would_exceed',
          });
        }
        // Re-read MERGED settings to pick up any `tools.disabled`
        // toggles applied since this ACP child booted. Reads need the
        // union (User + System + Workspace); writes target Workspace only.
        try {
          const fresh = loadFreshSettingsForWorkspace(
            this.config.getTargetDir(),
            config.getTargetDir(),
          );
          const mergedDisabled = fresh.merged.tools?.disabled;
          // Detect and stderr-log malformed `tools.disabled` before
          // clearing so a misconfigured settings file is loud.
          if (mergedDisabled !== undefined && !Array.isArray(mergedDisabled)) {
            process.stderr.write(
              `qwen serve: MCP restart for ${JSON.stringify(serverName)}: ` +
                `tools.disabled has unexpected type ${typeof mergedDisabled}; ` +
                `clearing disabled set — check settings.json. ` +
                `Expected an array of strings.\n`,
            );
          }
          // Use the shared `normalizeDisabledToolList` helper so
          // boot and restart paths agree on what counts as "disabled".
          const disabledList = normalizeDisabledToolList(mergedDisabled);
          config.setDisabledTools(new Set(disabledList));
        } catch (err) {
          // Settings load failures are non-fatal — fall through with
          // the existing in-memory snapshot.
          process.stderr.write(
            `qwen serve: MCP restart for ${JSON.stringify(serverName)} ` +
              `could not refresh disabledTools from merged settings ` +
              `(${err instanceof Error ? err.message : String(err)}); ` +
              `proceeding with the bootstrap snapshot — recently toggled ` +
              `tools may not take effect until daemon restart.\n`,
          );
        }
        // Pool-mode routing: when the pool holds entries for this name,
        // route through the pool. Legacy path stays as fallback.
        const poolSnapshot = this.mcpPool?.getSnapshot();
        const poolHasEntries =
          poolSnapshot !== undefined &&
          (poolSnapshot.byName[serverName]?.entryCount ?? 0) > 0;
        if (this.mcpPool && poolHasEntries) {
          const restartResults = await this.mcpPool.restartByName(serverName, {
            ...(entryIndex !== undefined ? { entryIndex } : {}),
          });
          // A missing session handle cannot be attributed to a specific
          // entry. Only a successful name-wide restart can restore it.
          const restoreMissing =
            entryIndex === undefined &&
            restartResults.length > 0 &&
            restartResults.every((result) => result.restarted);
          const updates = await Promise.allSettled(
            this.getLiveMcpConfigs(serverName).map(async (liveConfig) => {
              if (restoreMissing) {
                await liveConfig
                  .getToolRegistry()
                  ?.getMcpClientManager()
                  .restorePooledConnection(serverName);
              }
              const llmClient = liveConfig.getLlmClient?.();
              if (llmClient?.isInitialized?.()) {
                await llmClient.setTools?.();
              }
            }),
          );
          if (updates.some((update) => update.status === 'rejected')) {
            throw new RequestError(
              -32099,
              `Failed to synchronize MCP server ${JSON.stringify(serverName)} with all live sessions after restart.`,
              { errorKind: 'mcp_restart_failed', serverName },
            );
          }
          // When `entryIndex` doesn't match any current pool entry,
          // return an empty `entries` array (soft signal).
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName,
            entries: restartResults,
          });
        }
        // Route through `ToolRegistry.discoverToolsForServer` (not the
        // manager directly) so existing tools are purged before
        // rediscovery — ensures toggle-disable-then-restart works.
        // An explicit `entryIndex` against the legacy (no-pool) path
        // is invalid unless it's 0.
        if (entryIndex !== undefined && entryIndex !== 0) {
          throw RequestError.invalidParams(
            undefined,
            `entryIndex=${entryIndex} requested but pool not active for ` +
              `${JSON.stringify(serverName)} — legacy single-entry path ` +
              `only supports entryIndex=0 or undefined`,
          );
        }
        const start = Date.now();
        await this.reconnectMissingMcpServer(serverName);
        const disconnectedRuntime = this.getLiveMcpConfigs(serverName).find(
          (liveConfig) =>
            this.getMcpServerStatus(liveConfig, serverName) !==
            MCPServerStatus.CONNECTED,
        );
        if (disconnectedRuntime) {
          const postStatus = this.getMcpServerStatus(
            disconnectedRuntime,
            serverName,
          );
          throw new RequestError(
            -32099,
            `MCP server ${JSON.stringify(serverName)} did not reach a ` +
              `connected state in every live runtime after restart ` +
              `(status: ${postStatus}).`,
            {
              errorKind: 'mcp_restart_failed',
              serverName,
              mcpStatus: postStatus,
            },
          );
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
          serverName,
          restarted: true,
          durationMs: Date.now() - start,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
          this.initializeWorkspaceMcpDiscovery(),
        );
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpReload: {
        const forceReconnectAll = params['forceReconnectAll'];
        const forceReconnectWhich = params['forceReconnectWhich'];
        if (
          forceReconnectAll !== undefined &&
          typeof forceReconnectAll !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectAll must be a boolean',
          );
        }
        if (
          forceReconnectWhich !== undefined &&
          (!Array.isArray(forceReconnectWhich) ||
            forceReconnectWhich.some(
              (serverName) =>
                typeof serverName !== 'string' || serverName.length === 0,
            ))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectWhich must be an array of server names',
          );
        }
        if (forceReconnectAll === true && forceReconnectWhich !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'forceReconnectAll and forceReconnectWhich cannot be used together',
          );
        }
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
          this.reloadWorkspaceMcpDiscovery({
            forceReconnectAll: forceReconnectAll === true,
            forceReconnectWhich: forceReconnectWhich as string[] | undefined,
          }),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpManage: {
        const serverName = serverNameOf(params);
        const action = params['action'];
        if (
          action !== 'approve' &&
          action !== 'enable' &&
          action !== 'disable' &&
          action !== 'authenticate' &&
          action !== 'clear-auth'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing MCP manage action',
          );
        }
        const done = (changed: boolean) =>
          childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
            serverName,
            action,
            ok: true,
            changed,
          });
        const config = this.getWorkspaceMcpConfig(serverName);
        const servers = config.getMcpServers() ?? {};
        const server = servers[serverName];
        if (!server) {
          throw new RequestError(
            -32004,
            `MCP server not configured: ${JSON.stringify(serverName)}`,
            { errorKind: 'mcp_server_not_found', serverName },
          );
        }
        const toolRegistry = config.getToolRegistry();
        if (!toolRegistry) {
          throw RequestError.internalError(
            undefined,
            'ToolRegistry unavailable on this Config',
          );
        }

        if (action === 'approve') {
          if (!isGatedMcpScope(server.scope)) {
            throw RequestError.invalidParams(
              undefined,
              `MCP server is not approval-gated: ${serverName}`,
            );
          }
          const approvals = loadMcpApprovals();
          await approvals.setState(
            config.getWorkingDir(),
            serverName,
            server,
            'approved',
          );
          for (const liveConfig of this.getLiveMcpConfigs(serverName)) {
            liveConfig.approveMcpServerForSession(serverName);
          }
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'discover',
          );
          return done(true);
        }

        if (action === 'enable') {
          const settings = loadFreshSettingsForWorkspace(
            this.config.getTargetDir(),
            config.getTargetDir(),
          );
          let settingsChanged = false;
          for (const scope of [SettingScope.User, SettingScope.Workspace]) {
            const scopeSettings = settings.forScope(scope).settings;
            const currentExcluded = scopeSettings.mcp?.excluded || [];
            const filtered = currentExcluded.filter(
              (pattern: string) => pattern !== serverName,
            );
            if (filtered.length !== currentExcluded.length) {
              settings.setValue(scope, 'mcp.excluded', filtered);
              settingsChanged = true;
            }
          }
          let runtimeChanged = false;
          for (const liveConfig of this.getLiveMcpConfigs(serverName)) {
            const currentExcluded = liveConfig.getExcludedMcpServers() || [];
            const runtimeFiltered = currentExcluded.filter(
              (pattern: string) => pattern !== serverName,
            );
            if (runtimeFiltered.length !== currentExcluded.length) {
              liveConfig.setExcludedMcpServers(runtimeFiltered);
              runtimeChanged = true;
            }
          }
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'discover',
          );
          return done(settingsChanged || runtimeChanged);
        }

        if (action === 'disable') {
          const settings = loadFreshSettingsForWorkspace(
            this.config.getTargetDir(),
            config.getTargetDir(),
          );
          const userSettings = settings.forScope(SettingScope.User).settings;
          const workspaceSettings = settings.forScope(
            SettingScope.Workspace,
          ).settings;
          let targetScope = SettingScope.User;
          if (server.extensionName) {
            throw RequestError.invalidParams(
              undefined,
              `Cannot disable extension MCP server: ${serverName}`,
            );
          }
          if (
            server.scope === 'project' ||
            server.scope === 'workspace' ||
            workspaceSettings.mcpServers?.[serverName]
          ) {
            targetScope = SettingScope.Workspace;
          } else if (userSettings.mcpServers?.[serverName]) {
            targetScope = SettingScope.User;
          }
          const scopeSettings = settings.forScope(targetScope).settings;
          const currentExcluded = scopeSettings.mcp?.excluded || [];
          let settingsChanged = false;
          if (!matchesAnyServerPattern(serverName, currentExcluded)) {
            settings.setValue(targetScope, 'mcp.excluded', [
              ...currentExcluded,
              serverName,
            ]);
            settingsChanged = true;
          }
          let runtimeChanged = false;
          const liveConfigs = this.getLiveMcpConfigs(serverName);
          for (const liveConfig of liveConfigs) {
            const runtimeExcluded = liveConfig.getExcludedMcpServers() || [];
            if (!matchesAnyServerPattern(serverName, runtimeExcluded)) {
              liveConfig.setExcludedMcpServers([
                ...runtimeExcluded,
                serverName,
              ]);
              runtimeChanged = true;
            }
          }
          await this.reconcileMcpServerAcrossLiveConfigs(serverName, 'disable');
          return done(settingsChanged || runtimeChanged);
        }

        if (action === 'clear-auth') {
          const authProvider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
          await authProvider.revokeAndClearCredentials(
            serverName,
            server.oauth,
            server.httpUrl || server.url,
          );
          await this.reconcileMcpServerAcrossLiveConfigs(
            serverName,
            'disconnect',
          );
          return done(true);
        }

        let pending = this.pendingMcpAuthentications.get(serverName);
        if (!pending) {
          this.mcpAuthenticationResults.delete(serverName);
          const messages: string[] = [];
          let resolveStarted!: (value: {
            authUrl: string;
            messages: string[];
          }) => void;
          let rejectStarted!: (reason: unknown) => void;
          let startedTimer!: NodeJS.Timeout;
          const started = new Promise<{
            authUrl: string;
            messages: string[];
          }>((resolve, reject) => {
            resolveStarted = (value) => {
              clearTimeout(startedTimer);
              resolve(value);
            };
            rejectStarted = (reason) => {
              clearTimeout(startedTimer);
              reject(reason);
            };
            startedTimer = setTimeout(
              () =>
                rejectStarted(
                  new Error(
                    `MCP OAuth authentication did not provide a URL within ${MCP_OAUTH_START_TIMEOUT_MS / 1000} seconds`,
                  ),
                ),
              MCP_OAUTH_START_TIMEOUT_MS,
            );
            startedTimer.unref();
          });
          pending = { started };
          this.pendingMcpAuthentications.set(serverName, pending);

          const displayListener = (message: unknown) => {
            if (typeof message === 'string') {
              messages.push(message);
            } else if (message && typeof message === 'object') {
              const key = (message as { key?: unknown }).key;
              if (typeof key === 'string') messages.push(key);
            }
          };
          const authUrlListener = (url: unknown) => {
            if (typeof url === 'string') {
              resolveStarted({ authUrl: url, messages: [...messages] });
            }
          };
          appEvents.on(AppEvent.OauthDisplayMessage, displayListener);
          appEvents.on(AppEvent.OauthAuthUrl, authUrlListener);
          void (async () => {
            try {
              try {
                const oauthConfig = server.oauth ?? { enabled: false };
                const mcpServerUrl = server.httpUrl || server.url;
                const authProvider = new MCPOAuthProvider(
                  new MCPOAuthTokenStorage(),
                );
                await authProvider.authenticate(
                  serverName,
                  oauthConfig,
                  mcpServerUrl,
                  appEvents,
                );
                this.mcpAuthenticationResults.set(serverName, {
                  state: 'succeeded',
                });
              } catch (error) {
                this.mcpAuthenticationResults.set(serverName, {
                  state: 'failed',
                  error: error instanceof Error ? error.message : String(error),
                });
                rejectStarted(error);
                debugLogger.warn(
                  `MCP OAuth authentication failed for ${serverName}:`,
                  error,
                );
                return;
              }
              try {
                await this.reconcileMcpServerAcrossLiveConfigs(
                  serverName,
                  'discover',
                );
              } catch (error) {
                debugLogger.warn(
                  `MCP OAuth authenticated for ${serverName}, but tool synchronization failed:`,
                  error,
                );
              }
            } finally {
              appEvents.removeListener(
                AppEvent.OauthDisplayMessage,
                displayListener,
              );
              appEvents.removeListener(AppEvent.OauthAuthUrl, authUrlListener);
              this.pendingMcpAuthentications.delete(serverName);
            }
          })();
        }

        const { authUrl, messages } = await pending.started;
        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
          serverName,
          action,
          ok: true,
          pending: true,
          messages,
          authUrl,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart: {
        const requestId = requestIdOf(params);
        const prompt = params['prompt'];
        const options = parseWorkspaceGenerationOptions(params);
        if (
          typeof prompt !== 'string' ||
          !prompt.trim() ||
          Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES ||
          params['purpose'] !== 'text' ||
          !options
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid workspace generation request',
          );
        }
        if (this.workspaceGenerationControllers.has(requestId)) {
          throw RequestError.invalidParams(
            undefined,
            'Duplicate workspace generation requestId',
          );
        }
        const controller = new AbortController();
        this.workspaceGenerationControllers.set(requestId, controller);
        const result = await runCancellableGeneration({
          controller,
          timeoutMs: GENERATION_TIMEOUT_MS,
          label: `[ACP] workspace generation cancelled: requestId=${requestId}`,
          cancelledFields: { requestId },
          logger: debugLogger,
          run: async (signal) => ({
            requestId,
            ...(await executeGeneration(
              this.config,
              requestId,
              prompt.trim(),
              signal,
              (event) =>
                notifyDaemon(
                  this.connection,
                  CHILD_NOTIFICATIONS.workspaceGenerationEvent,
                  { v: 1, requestId, event },
                ),
              options,
            )),
          }),
          onCleanup: () => {
            this.workspaceGenerationControllers.delete(requestId);
          },
        });
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
          result,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate: {
        const description = params['description'];
        if (
          typeof description !== 'string' ||
          !description.trim() ||
          description.length > 4096
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing description (max 4096 chars)',
          );
        }
        // No end-to-end AbortSignal from the bridge ext-method yet.
        // The bridge may time out via Promise.race, but that only
        // rejects the caller — this generator keeps running until it
        // finishes naturally. A real fix requires wiring an abort
        // signal through the ext-method protocol.
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate,
          await subagentGenerator(
            description.trim(),
            this.config,
            AbortSignal.timeout(5 * 60_000),
          ),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel: {
        const requestId = requestIdOf(params);
        const controller = this.workspaceGenerationControllers.get(requestId);
        const cancelled = controller !== undefined;
        if (cancelled) {
          controller.abort(CLIENT_GENERATION_CANCEL_REASON);
          this.workspaceGenerationControllers.delete(requestId);
        }
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel,
          { requestId, cancelled },
        );
      }
      case MCP_APP_METHODS.call:
      case MCP_APP_METHODS.cancel: {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP App calls require a trusted private ACP parent',
          );
        }
        const { sessionId, callId } = params;
        if (
          typeof sessionId !== 'string' ||
          typeof callId !== 'string' ||
          !callId.startsWith('mcp-app-')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid MCP App session or call id',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        if (method === MCP_APP_METHODS.cancel) {
          session.cancelMcpAppCall(callId);
          return childResult(method, {});
        }
        const { serverName, resourceUri, name, arguments: args } = params;
        if (
          typeof serverName !== 'string' ||
          typeof resourceUri !== 'string' ||
          typeof name !== 'string' ||
          !args ||
          typeof args !== 'object' ||
          Array.isArray(args)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid MCP App tool call',
          );
        }
        return childResult(
          method,
          await session.callMcpAppTool(callId, {
            serverName,
            resourceUri,
            name,
            arguments: args as Record<string, unknown>,
          }),
        );
      }
      case GENERATED_UI_STATE_GET_METHOD:
      case GENERATED_UI_STATE_SET_METHOD: {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'View state requires a trusted private ACP parent',
          );
        }
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !sessionId) {
          throw RequestError.invalidParams(undefined, 'Invalid sessionId');
        }
        const service = this.sessionOrThrow(sessionId)
          .getConfig()
          .getGeneratedUiStateService();
        if (!service)
          throw new GeneratedUiStateError(
            'state_unavailable',
            'View state is unavailable without chat recording',
          );
        if (method === GENERATED_UI_STATE_GET_METHOD)
          return childResult(method, await service.get(params['cardId']));
        return childResult(
          method,
          await service.set(
            params['cardId'],
            params['baseRevision'],
            params['value'],
          ),
        );
      }
      case SESSION_SOURCES_METHODS.list:
      case SESSION_SOURCES_METHODS.upsert:
      case SESSION_SOURCES_METHODS.remove:
      case SESSION_SOURCES_METHODS.copy: {
        if (!this.isTrustedManagedParent()) {
          throw RequestError.invalidParams(
            undefined,
            'Sources require a trusted private ACP parent',
          );
        }
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !sessionId) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid source sessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const sourceConfig = session.getConfig();
        const service = sourceConfig.getSessionSourceService();
        if (
          method === SESSION_SOURCES_METHODS.copy &&
          !service &&
          !sourceConfig.getChatRecordingService()
        ) {
          return childResult(SESSION_SOURCES_METHODS.copy, { warnings: [] });
        }
        if (!service)
          throw new SessionSourceError(
            'source_persistence_unavailable',
            'Session sources unavailable',
          );
        if (method === SESSION_SOURCES_METHODS.list)
          return childResult(
            SESSION_SOURCES_METHODS.list,
            await service.list(),
          );
        if (method === SESSION_SOURCES_METHODS.upsert)
          return childResult(
            SESSION_SOURCES_METHODS.upsert,
            await service.upsert(params['input']),
          );
        if (method === SESSION_SOURCES_METHODS.remove) {
          const sourceId = params['sourceId'];
          if (
            typeof sourceId !== 'string' ||
            !sourceId ||
            sourceId.length > 200
          )
            throw new SessionSourceError('invalid_source', 'Invalid source ID');
          return childResult(
            SESSION_SOURCES_METHODS.remove,
            await service.remove(sourceId),
          );
        }
        const targetSessionId = params['targetSessionId'];
        const targetCwd = params['targetCwd'];
        const attachmentIds = params['attachmentIds'];
        if (
          typeof targetSessionId !== 'string' ||
          !SESSION_ID_RE.test(targetSessionId) ||
          targetSessionId === sessionId ||
          typeof targetCwd !== 'string' ||
          path.resolve(targetCwd) !==
            path.resolve(sourceConfig.storage.getProjectRoot()) ||
          !Array.isArray(attachmentIds) ||
          attachmentIds.some((id) => typeof id !== 'string')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid source copy target',
          );
        }
        const sources = (await service.list()).sources;
        if (!sources.length)
          return childResult(SESSION_SOURCES_METHODS.copy, { warnings: [] });
        const targetData = await sourceConfig
          .getSessionService()
          .loadSession(targetSessionId);
        if (
          !targetData?.conversation.messages.some(
            (record) => record.forkedFrom?.sessionId === sessionId,
          )
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Source copy target is not a fork of this session',
          );
        }
        let temporaryConfig: Config | undefined;
        try {
          const targetConfig =
            this.sessions.get(targetSessionId)?.getConfig() ??
            (temporaryConfig = await this.newSessionConfig(
              targetCwd,
              [],
              loadFreshSettingsForWorkspace(
                this.config.getTargetDir(),
                targetCwd,
              ),
              undefined,
              targetSessionId,
              true,
              {
                skipMcpDiscovery: true,
                skipHooks: true,
                skipSkillManager: true,
                skipFileCheckpointing: true,
                lenientToolWarmup: true,
              },
            ));
          const targetService = targetConfig.getSessionSourceService();
          if (!targetService)
            throw new SessionSourceError(
              'source_persistence_unavailable',
              'Target sources unavailable',
            );
          return childResult(
            SESSION_SOURCES_METHODS.copy,
            await targetService.copyFrom(sources, attachmentIds as string[]),
          );
        } finally {
          if (temporaryConfig) {
            try {
              await this.cleanupUnstoredConfig(temporaryConfig);
            } catch (error) {
              debugLogger.warn('Failed to clean up source copy config:', error);
            }
          }
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist: {
        const sessionId = sessionIdOf(params);
        const kind = params['kind'];
        if (kind !== 'event' && kind !== 'snapshot') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing artifact persist kind',
          );
        }
        const payload = params['payload'];
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing artifact persist payload',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const recording = session.getConfig().getChatRecordingService();
        if (!recording) {
          throw RequestError.internalError(
            undefined,
            'Chat recording service unavailable',
          );
        }
        if (kind === 'event') {
          await recording.recordSessionArtifactEvent(
            parseSessionArtifactEventPayload(payload, sessionId),
          );
        } else {
          await recording.recordSessionArtifactSnapshot(
            parseSessionArtifactSnapshotPayload(payload, sessionId),
          );
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
          sessionId,
          persisted: true,
          kind,
        });
      }
      case 'qwen/session/recordTextElements': {
        const sessionId = params['sessionId'];
        const content = params['content'];
        const textElements = params['textElements'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (typeof content !== 'string' || !Array.isArray(textElements)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid user text elements payload',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        await session.assertCanStartTurn();
        const recording = session.getConfig().getChatRecordingService();
        if (!recording) {
          throw RequestError.internalError(
            undefined,
            'Chat recording service unavailable',
          );
        }
        await recording.recordUserTextElements({ content, textElements });
        return { sessionId, persisted: true };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTitle: {
        const sessionId = sessionIdOf(params);
        const initial =
          params['displayName'] === undefined &&
          params['initialDisplayName'] !== undefined;
        const displayName =
          params[initial ? 'initialDisplayName' : 'displayName'];
        const titleSource = params['titleSource'];
        if (typeof displayName !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing displayName',
          );
        }
        if (displayName.length > SESSION_TITLE_MAX_LENGTH) {
          throw RequestError.invalidParams(
            undefined,
            `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const source = initial || titleSource === 'auto' ? 'auto' : 'manual';
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          ok = initial
            ? await recording.recordInitialTitle(displayName)
            : await recording.recordCustomTitle(displayName, source);
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionTitle, {
          sessionId,
          displayName,
          titleSource: source,
          persisted: ok,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionParent: {
        const sessionId = params['sessionId'];
        const parentSessionId = params['parentSessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof parentSessionId !== 'string' ||
          parentSessionId.length === 0
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing parentSessionId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          // Awaited: `recordParentSession` resolves only once the record is
          // durably written, so `persisted` never claims success for a write
          // that silently failed.
          ok = await recording.recordParentSession(parentSessionId);
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionParent, {
          sessionId,
          parentSessionId,
          persisted: ok,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionSource: {
        const sessionId = params['sessionId'];
        const sourceType = params['sourceType'];
        const sourceId = params['sourceId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const source = parseSessionSource(sourceType, sourceId);
        if ('error' in source || source.sourceType === undefined) {
          throw RequestError.invalidParams(
            undefined,
            'error' in source ? source.error : 'Invalid or missing sourceType',
          );
        }
        if (isReservedStandaloneSessionSourceType(source.sourceType)) {
          const standaloneSession = this.sessionOrThrow(sessionId);
          if (
            params[DAEMON_OWNED_STANDALONE_CREATION_KEY] !== true ||
            this.privateParentState !== 'trusted' ||
            !isReservedStandaloneSessionSourceType(
              standaloneSession.getConfig().getSessionSourceType(),
            )
          ) {
            throw RequestError.invalidParams(
              undefined,
              '`standalone` is reserved for daemon-owned session creation',
            );
          }
        }
        const session = this.sessionOrThrow(sessionId);
        if (
          source.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE &&
          (!this.isTrustedManagedParent() ||
            session.getConfig().getSessionSourceType() !==
              AGENT_HOST_SESSION_SOURCE_TYPE)
        ) {
          throw RequestError.invalidParams(
            undefined,
            '`agent-host` is reserved for daemon-owned host creation',
          );
        }
        if (isCompatibleLiveSessionSource(source)) {
          await session.enableLiveScreenContext();
        }
        const recording = session.getConfig().getChatRecordingService();
        let ok = false;
        if (recording) {
          ok = await recording.recordSessionSource(
            source.sourceType,
            source.sourceId,
          );
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionSource, {
          sessionId,
          sourceType: source.sourceType,
          ...(source.sourceId !== undefined
            ? { sourceId: source.sourceId }
            : {}),
          persisted: ok,
          ...(!ok
            ? {
                reason: recording
                  ? ('write_not_confirmed' as const)
                  : ('recording_unavailable' as const),
              }
            : {}),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLiveConversation: {
        const sessionId = sessionIdOf(params);
        const active = params['active'];
        if (typeof active !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing active state',
          );
        }
        await this.sessionOrThrow(sessionId).setLiveConversationActive(active);
        return childResult(method, { sessionId, active });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript: {
        return childResult(
          method,
          await handleSessionLiveTranscript(
            params,
            (sessionId, transcript, model) =>
              this.sessionOrThrow(sessionId).appendLiveConversationTranscript(
                transcript,
                model,
              ),
          ),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionModelUsage:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionModelUsage,
          handleSessionModelUsage(params, this.sessionOrThrow.bind(this)),
        );
      case SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification: {
        const sessionId = sessionIdOf(params);
        const displayText = params['displayText'];
        const modelText = params['modelText'];
        const taskId = params['taskId'];
        const status = params['status'];
        const kind = params['kind'];
        const toolUseId = params['toolUseId'];
        const label = params['label'];
        const fromSession = params['fromSession'];
        const sourceSessionId = isObjectRecord(fromSession)
          ? fromSession['sessionId']
          : undefined;
        const sourceWorkspaceCwd = isObjectRecord(fromSession)
          ? fromSession['workspaceCwd']
          : undefined;
        const sentMessageContext = params['sentMessageContext'];
        if (
          typeof displayText !== 'string' ||
          displayText.length === 0 ||
          displayText.length > 8_192
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification displayText',
          );
        }
        if (
          typeof modelText !== 'string' ||
          modelText.length === 0 ||
          modelText.length > 32_768
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification modelText',
          );
        }
        if (
          typeof taskId !== 'string' ||
          taskId.length === 0 ||
          taskId.length > 256
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing background notification taskId',
          );
        }
        if (
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'cancelled'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification status',
          );
        }
        if (kind !== 'agent') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification kind',
          );
        }
        if (
          toolUseId !== undefined &&
          (typeof toolUseId !== 'string' ||
            toolUseId.length === 0 ||
            toolUseId.length > 256)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification toolUseId',
          );
        }
        if (
          label !== undefined &&
          (typeof label !== 'string' ||
            label.trim().length === 0 ||
            label.length > 256)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification label',
          );
        }
        if (
          fromSession !== undefined &&
          (typeof sourceSessionId !== 'string' ||
            !sourceSessionId ||
            sourceSessionId.length > 256 ||
            typeof sourceWorkspaceCwd !== 'string' ||
            !sourceWorkspaceCwd ||
            sourceWorkspaceCwd.length > 4_096)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification source session',
          );
        }
        const closingTag = '</task-notification>';
        if (
          sentMessageContext !== undefined &&
          (fromSession === undefined ||
            typeof sentMessageContext !== 'string' ||
            sentMessageContext.length > MAX_EXTERNAL_RECORD_TEXT_LENGTH ||
            !modelText.startsWith('<task-notification>') ||
            !modelText.endsWith(closingTag))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid background notification sent message context',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const result = await session.enqueueBackgroundNotification({
          displayText,
          modelText,
          ...(typeof sentMessageContext === 'string'
            ? { sentMessageContext }
            : {}),
          taskId,
          status,
          kind,
          ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
          ...(typeof label === 'string' ? { label } : {}),
          ...(typeof sourceSessionId === 'string' &&
          typeof sourceWorkspaceCwd === 'string'
            ? {
                structured: {
                  fromSession: {
                    sessionId: sourceSessionId,
                    workspaceCwd: sourceWorkspaceCwd,
                  },
                },
              }
            : {}),
        });
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
          { sessionId, accepted: result.accepted },
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionExternalRecord: {
        const sessionId = sessionIdOf(params);
        const request = parseSessionExternalRecordParams(params);
        if (typeof request === 'string') {
          throw RequestError.invalidParams(undefined, request);
        }
        const session = this.sessionOrThrow(sessionId);
        try {
          const result = await session.appendExternalRecord(request);
          return childResult(SERVE_CONTROL_EXT_METHODS.sessionExternalRecord, {
            sessionId,
            recordId: result.recordId,
            created: result.created,
            ...(result.deferred ? { deferred: true } : {}),
          });
        } catch (error) {
          // A Managed session's log has no mapping for these records
          // (`ManagedSessionRecordSink.canCarry`); say so in a form the
          // daemon can branch on instead of an opaque internal error.
          if (
            error instanceof Error &&
            (error as { code?: unknown }).code ===
              'managed_session_record_refused'
          ) {
            throw RequestError.invalidParams(
              { errorKind: 'managed_session_unsupported' },
              'Session agents are not supported in managed sessions.',
            );
          }
          throw error;
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionClose: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawDrainTimeoutMs = params['drainTimeoutMs'];
        if (
          rawDrainTimeoutMs !== undefined &&
          (typeof rawDrainTimeoutMs !== 'number' ||
            !Number.isSafeInteger(rawDrainTimeoutMs) ||
            rawDrainTimeoutMs < 1 ||
            rawDrainTimeoutMs > 2_147_483_647)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid session close drain timeout',
          );
        }
        const cancelReason = params['cancelReason'];
        if (cancelReason !== undefined && cancelReason !== 'user') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid session close cancellation reason',
          );
        }
        const operationId = params['retirementOperationId'];
        if (
          operationId !== undefined &&
          (typeof operationId !== 'string' ||
            operationId.length !== 36 ||
            params['requireFlush'] !== true ||
            params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] !== true ||
            cancelReason !== undefined)
        )
          throw RequestError.invalidParams(
            undefined,
            'Invalid strict retirement request',
          );
        const outcome = await this.closeStoredSession(sessionId, {
          retirement: operationId !== undefined,
          ...(cancelReason === 'user' ? { cancelReason } : {}),
          requireFlush: params['requireFlush'] === true,
          skipTitleReanchor: params['skipTitleReanchor'] === true,
          onlyIfUnheld: params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true,
          ...(typeof rawDrainTimeoutMs === 'number'
            ? { drainTimeoutMs: rawDrainTimeoutMs }
            : {}),
        });
        // `holds` rides along only on a refusal, so the response every existing
        // caller already parses keeps its exact shape.
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId,
          closed: outcome.closed,
          ...(outcome.closed ? {} : { holds: outcome.holds }),
          ...(outcome.retirementUnavailable
            ? { retirementUnavailable: true as const }
            : {}),
          ...(operationId === undefined
            ? {}
            : { retirementOperationId: operationId }),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionCd: {
        const sessionId = params['sessionId'];
        const targetPath = params['path'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (
          typeof targetPath !== 'string' ||
          targetPath.length === 0 ||
          !path.isAbsolute(targetPath) ||
          targetPath.includes('\0')
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing path (must be an absolute path)',
          );
        }
        const managedRelocation = params['managedRelocation'];
        if (
          managedRelocation !== undefined &&
          managedRelocation !== 'live-conversation'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid managed relocation capability',
          );
        }
        const conversationDirectoryExpectation =
          parseConversationDirectoryExpectation(
            params['conversationDirectoryExpectation'],
          );
        if (
          conversationDirectoryExpectation !== undefined &&
          managedRelocation !== 'live-conversation'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed conversation directory expectation requires managed relocation',
          );
        }
        const allowedRoots = params['allowedRoots'];

        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        // A Managed session's Runtime worker is bound to the directory the
        // session was admitted in, where M3 judged it.
        if (config.getSessionExecutionEngine?.() === 'managed') {
          throw RequestError.invalidParams(
            { errorKind: 'unsupported_operation' },
            'A Managed session cannot change its directory.',
          );
        }
        const standalone = isReservedStandaloneSessionSourceType(
          config.getSessionSourceType(),
        );
        if (
          standalone &&
          (managedRelocation !== 'live-conversation' ||
            conversationDirectoryExpectation === undefined)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Standalone relocation requires an exact managed directory expectation',
          );
        }
        if (conversationDirectoryExpectation !== undefined) {
          if (
            this.privateParentState !== 'trusted' ||
            conversationDirectoryExpectation.canonicalSessionId !==
              normalizeSessionIdForLookup(sessionId) ||
            !Array.isArray(allowedRoots) ||
            allowedRoots.length !== 1 ||
            typeof allowedRoots[0] !== 'string' ||
            !isSameConversationPath(
              allowedRoots[0],
              conversationDirectoryExpectation.root.canonicalPath,
            ) ||
            !isSameConversationPath(
              targetPath,
              conversationDirectoryExpectation.child.canonicalPath,
            )
          ) {
            throw managedConversationDirectoryError(false);
          }
          await assertManagedConversationDirectoryIdentity(
            conversationDirectoryExpectation,
          );
        }

        // Restrictive sandbox check
        if (config.isRestrictiveSandbox()) {
          throw new RequestError(-32003, 'Restrictive sandbox mode active', {
            errorKind: 'restrictive_sandbox',
          });
        }

        // Verify directory exists
        const stats = await statTrustedSessionCdTarget(
          targetPath,
          config.getTargetDir(),
          allowedRoots,
          conversationDirectoryExpectation === undefined &&
            managedRelocation !== 'live-conversation',
          config.getFolderTrust?.() === true,
        );
        if (!stats) {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(true);
          }
          throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
            errorKind: 'directory_not_found',
            path: targetPath,
          });
        }
        if (!stats.isDirectory()) {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(false);
          }
          throw new RequestError(-32002, `Not a directory: ${targetPath}`, {
            errorKind: 'directory_not_found',
            path: targetPath,
          });
        }

        // Canonicalize path
        let canonicalPath: string;
        try {
          canonicalPath = await fs.realpath(targetPath);
        } catch (error) {
          if (conversationDirectoryExpectation !== undefined) {
            throw managedConversationDirectoryError(
              (error as NodeJS.ErrnoException).code === 'ENOENT',
            );
          }
          throw error;
        }

        let containmentRoots = allowedRoots;
        let managedTrustAllowed = false;
        if (managedRelocation === 'live-conversation') {
          if (this.privateParentState !== 'trusted') {
            throw RequestError.invalidParams(
              undefined,
              'Live managed relocation requires a trusted private ACP parent',
            );
          }
          if (
            !Array.isArray(allowedRoots) ||
            allowedRoots.length !== 1 ||
            typeof allowedRoots[0] !== 'string' ||
            !path.isAbsolute(allowedRoots[0]) ||
            allowedRoots[0].includes('\0')
          ) {
            throw RequestError.invalidParams(
              undefined,
              'Live managed relocation requires one absolute allowed root',
            );
          }

          const rootPath = allowedRoots[0];
          let rootBefore: Stats;
          let canonicalRoot: string;
          let rootAfter: Stats;
          try {
            rootBefore = await fs.lstat(rootPath);
            canonicalRoot = await fs.realpath(rootPath);
            rootAfter = await fs.lstat(canonicalRoot);
          } catch {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only allowed root',
              { errorKind: 'containment_violation', path: rootPath },
            );
          }
          if (
            !isOwnerOnlyDirectory(rootBefore) ||
            !isOwnerOnlyDirectory(rootAfter) ||
            !isSameDirectoryIdentity(rootBefore, rootAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              (!isSameConversationPath(
                canonicalRoot,
                conversationDirectoryExpectation.root.canonicalPath,
              ) ||
                !hasExpectedManagedDirectoryIdentity(
                  rootAfter,
                  conversationDirectoryExpectation.root,
                )))
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only allowed root',
              { errorKind: 'containment_violation', path: rootPath },
            );
          }

          let targetBefore: Stats;
          let targetAfter: Stats;
          try {
            targetBefore = await fs.lstat(targetPath);
            targetAfter = await fs.lstat(canonicalPath);
          } catch (error) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(
                (error as NodeJS.ErrnoException).code === 'ENOENT',
              );
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only direct child',
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }
          const relativeTarget = path.relative(canonicalRoot, canonicalPath);
          // The shared escape test keeps this gate consistent with the other
          // containment sites. Conversation directories are system-named
          // `conversation-<sha256 hex>`; the escape test also covers the generic
          // managed-relocation branch, which admits any owner-only direct child.
          if (
            !isOwnerOnlyDirectory(targetBefore) ||
            !isOwnerOnlyDirectory(targetAfter) ||
            !isSameDirectoryIdentity(targetBefore, targetAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              (!isSameConversationPath(
                canonicalPath,
                conversationDirectoryExpectation.child.canonicalPath,
              ) ||
                !hasExpectedManagedDirectoryIdentity(
                  targetAfter,
                  conversationDirectoryExpectation.child,
                ))) ||
            relativeTarget.length === 0 ||
            !isContainedRelative(relativeTarget) ||
            relativeTarget.includes(path.sep)
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation requires an owner-only direct child',
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }

          let rootFinal: Stats;
          try {
            rootFinal = await fs.lstat(canonicalRoot);
          } catch {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation allowed root changed during validation',
              { errorKind: 'containment_violation', path: canonicalRoot },
            );
          }
          if (
            !isOwnerOnlyDirectory(rootFinal) ||
            !isSameDirectoryIdentity(rootFinal, rootAfter) ||
            (conversationDirectoryExpectation !== undefined &&
              !hasExpectedManagedDirectoryIdentity(
                rootFinal,
                conversationDirectoryExpectation.root,
              ))
          ) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              'Live managed relocation allowed root changed during validation',
              { errorKind: 'containment_violation', path: canonicalRoot },
            );
          }
          containmentRoots = [canonicalRoot];
          managedTrustAllowed = true;
        }

        // Server-controlled containment check (worktree create/restore).
        // Must run BEFORE the no-op check: a no-op cd to a directory
        // outside the allowed roots must still be rejected.
        if (Array.isArray(containmentRoots) && containmentRoots.length > 0) {
          const canonicalRoots = await Promise.all(
            containmentRoots.map(async (root: unknown) =>
              typeof root === 'string'
                ? await canonicalizeAllowedRoot(root)
                : undefined,
            ),
          );
          const contained = canonicalRoots.some((root) => {
            if (root === undefined) return false;
            const rel = path.relative(root, canonicalPath);
            return isContainedRelative(rel);
          });
          if (!contained) {
            if (conversationDirectoryExpectation !== undefined) {
              throw managedConversationDirectoryError(false);
            }
            throw new RequestError(
              -32004,
              `Path outside allowed roots: ${canonicalPath}`,
              { errorKind: 'containment_violation', path: canonicalPath },
            );
          }
        }

        const previousCwd = config.getTargetDir();
        let trustValidated = false;
        const validateTrust = () => {
          if (
            managedTrustAllowed ||
            // Folder-trust enablement is bound to the workspace this session
            // was admitted under: `config.getFolderTrust()` is
            // `security.folderTrust.enabled` from that workspace, set once at
            // construction and never moved by `relocateWorkingDirectory`.
            // Deliberately NOT the process-wide `this.settings` cache (holds
            // another workspace's value in a multi-workspace daemon — the bug
            // this fixes), and deliberately NOT a live re-read keyed on the
            // current cwd: a cd moves `targetDir` into a subdirectory that
            // carries no `.qwen/settings.json`, so a cwd-keyed read resolves
            // disabled after the first cd and disarms the gate for the rest of
            // the session. `security.folderTrust.enabled` is `requiresRestart`,
            // so binding it at admission matches its declared semantics.
            !config.getFolderTrust()
          ) {
            trustValidated = true;
            return;
          }
          const trustedFolders = loadTrustedFolders();
          if (trustedFolders.isPathTrusted(canonicalPath) !== true) {
            throw new RequestError(
              -32001,
              `Directory not trusted: ${canonicalPath}`,
              { errorKind: 'directory_not_trusted', path: canonicalPath },
            );
          }
          trustValidated = true;
        };
        if (canonicalPath !== previousCwd) {
          validateTrust();
        }

        const releaseGate = await beginSessionCloseAfterCurrentGate(
          session,
          SESSION_DRAIN_TIMEOUT_MS,
          'gate',
        );
        const cwdEpoch = this.workflowAncestorTrustCwdEpochs.get(config) ?? 0;
        this.workflowAncestorTrustCwdEpochs.set(config, cwdEpoch + 1);
        let cwdRestored = false;
        try {
          const settledPreviousCwd = config.getTargetDir();
          if (
            canonicalPath === settledPreviousCwd &&
            conversationDirectoryExpectation === undefined
          ) {
            cwdRestored = true;
            return childResult(SERVE_CONTROL_EXT_METHODS.sessionCd, {
              previousCwd: settledPreviousCwd,
              newCwd: canonicalPath,
              warnings: [],
            });
          }
          if (!trustValidated) {
            validateTrust();
          }

          await waitForSessionDrain(
            session.waitForActiveTurnsToSettle(),
            SESSION_DRAIN_TIMEOUT_MS,
            'close',
          );
          if (
            conversationDirectoryExpectation !== undefined &&
            session.hasStandaloneRelocationBlockers()
          ) {
            throw new RequestError(
              -32602,
              'Cannot relocate while standalone background work is active',
              { errorKind: 'session_busy' },
            );
          }

          // Relocate working directory (skip process.chdir and artifact
          // migration for ACP — storage stays at the bound workspace so
          // branch/load/lifecycle paths remain consistent).
          const warnings: string[] = [];
          const relocation = await config.relocateWorkingDirectory(
            canonicalPath,
            canonicalPath,
            { skipProcessChdir: true, skipArtifactMigration: true },
          );
          if (conversationDirectoryExpectation !== undefined) {
            await assertManagedConversationDirectoryIdentity(
              conversationDirectoryExpectation,
            );
            const { root, child } = conversationDirectoryExpectation;
            const [rootPin, childPin] = await Promise.all([
              OverlayDirectoryPin.capture(root.canonicalPath, root),
              OverlayDirectoryPin.capture(child.canonicalPath, child),
            ]);
            const disposePins = () => {
              rootPin?.close();
              childPin?.close();
            };
            try {
              session.installPendingManagedConversationBinding(
                conversationDirectoryExpectation,
                async (released) => {
                  if (!released) {
                    return assertManagedConversationDirectoryIdentity(
                      conversationDirectoryExpectation,
                    );
                  }
                  const [rootInode, childInode] = await Promise.all([
                    rootPin?.changedInode(),
                    childPin?.changedInode(),
                  ]);
                  await assertManagedConversationDirectoryIdentity({
                    ...conversationDirectoryExpectation,
                    root: rootInode ? { ...root, inode: rootInode } : root,
                    child: childInode ? { ...child, inode: childInode } : child,
                  });
                },
                disposePins,
              );
            } catch (error) {
              disposePins();
              throw error;
            }
          }
          if (relocation.memoryRefreshError) {
            warnings.push(
              `Memory refresh failed: ${
                relocation.memoryRefreshError instanceof Error
                  ? relocation.memoryRefreshError.message
                  : String(relocation.memoryRefreshError)
              }`,
            );
          }
          if (relocation.mcpRefreshError) {
            warnings.push(
              `MCP refresh failed: ${
                relocation.mcpRefreshError instanceof Error
                  ? relocation.mcpRefreshError.message
                  : String(relocation.mcpRefreshError)
              }`,
            );
          }

          try {
            await config
              .getLlmClient()
              ?.addWorkingDirectoryChangedContext(
                settledPreviousCwd,
                canonicalPath,
              );
          } catch (error) {
            warnings.push(
              `Model context refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }

          cwdRestored = true;
          return childResult(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            previousCwd: settledPreviousCwd,
            newCwd: canonicalPath,
            warnings,
          });
        } finally {
          this.workflowAncestorTrustCwdEpochs.set(config, cwdEpoch + 2);
          releaseGate();
          if (cwdRestored) session.releaseAutomaticWorkAfterCwdRestore();
        }
      }
      case SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit:
      case SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease: {
        const sessionId = sessionIdOf(params);
        if (this.privateParentState !== 'trusted') {
          throw RequestError.invalidParams(
            undefined,
            'Managed conversation binding requires a trusted private ACP parent',
          );
        }
        const expectation = parseConversationDirectoryExpectation(
          params['conversationDirectoryExpectation'],
        );
        if (
          expectation === undefined ||
          expectation.canonicalSessionId !==
            normalizeSessionIdForLookup(sessionId)
        ) {
          throw managedConversationDirectoryError(false);
        }
        const session = this.sessionOrThrow(sessionId);
        if (
          !isReservedStandaloneSessionSourceType(
            session.getConfig().getSessionSourceType(),
          )
        ) {
          throw managedConversationDirectoryError(false);
        }
        await assertManagedConversationDirectoryIdentity(expectation);
        if (
          method ===
          SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit
        ) {
          await session.commitManagedConversationBinding(expectation);
          return childResult(
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
            { sessionId, committed: true },
          );
        }
        await session.releaseManagedConversationBinding(expectation);
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
          { sessionId, released: true },
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionApprovalMode: {
        const sessionId = sessionIdOf(params);
        const mode = params['mode'];
        const planMode = params['planMode'];
        if (
          typeof mode !== 'string' ||
          !APPROVAL_MODES.includes(mode as ApprovalMode)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid approval mode; allowed: ${APPROVAL_MODES.join(', ')}`,
          );
        }
        if (
          planMode !== undefined &&
          (typeof planMode !== 'boolean' || mode === ApprovalMode.PLAN)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'planMode must be a boolean with a non-plan execution mode',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const previous = config.getApprovalMode();
        try {
          if (typeof planMode === 'boolean') {
            config.setPlanMode(planMode, mode as ApprovalMode);
          } else {
            config.setApprovalMode(mode as ApprovalMode);
          }
        } catch (err) {
          // `TrustGateError` is the core's structured rejection for
          // untrusted-folder + privileged-mode. We re-raise it as a
          // JSON-RPC error whose `data.errorKind` is the literal the
          // bridge looks for to reconstruct a typed `TrustGateError` on
          // the daemon side (JSON-RPC strips the class name across the
          // wire). Other errors propagate unchanged.
          if (err instanceof Error && err.name === 'TrustGateError') {
            throw new RequestError(-32003, err.message, {
              errorKind: 'trust_gate',
            });
          }
          throw err;
        }
        const current = config.getApprovalMode();
        if ((current === 'plan') !== (previous === 'plan')) {
          session.clearActiveTodoPlanRevision();
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          previous,
          current,
          ...(current === ApprovalMode.PLAN
            ? {
                planExecutionMode:
                  config.getPlanExecutionMode?.() ?? config.getPrePlanMode?.(),
              }
            : {}),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow: {
        const enabled = params['enabled'];
        if (typeof enabled !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing Session Workflow setting',
          );
        }
        // Same-value guard: the settings POST routes push the post-write
        // *effective* value, and a system-scope settings file can shadow a
        // workspace write, so the effective value can equal the override
        // already pinned here. Re-applying would clear every live session's
        // active plan revision even though the gate never changed (the
        // workspaceReload twin above guards its no-op case the same way).
        // This only covers the already-pinned case: on the first write the
        // override is still `undefined`, so the per-session no-op decision
        // inside applySessionWorkflowOverrideToLiveSessions catches a first
        // write whose pushed value matches what live sessions already derive
        // from settings.
        if (this.sessionWorkflowEnabledOverride === enabled) {
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
            { enabled, sessionsUpdated: 0 },
          );
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow, {
          enabled,
          sessionsUpdated:
            this.applySessionWorkflowOverrideToLiveSessions(enabled),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionLanguage: {
        const sessionId = sessionIdOf(params);
        const language = params['language'];
        const syncOutputLanguage = params['syncOutputLanguage'] === true;

        const allowedLanguages = [
          ...SUPPORTED_LANGUAGES.map((l) => l.code),
          'auto',
        ];
        if (
          typeof language !== 'string' ||
          !allowedLanguages.includes(language)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid language; must be one of: ${allowedLanguages.join(', ')}`,
          );
        }

        const session = this.sessionOrThrow(sessionId);

        try {
          await setLanguageAsync(language);
        } catch (err) {
          debugLogger.warn('setLanguageAsync failed:', err);
          throw new RequestError(
            -32603,
            `Failed to switch UI language: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const resolvedLanguage = getCurrentLanguage();
        // The sandbox allows a live UI switch, but not host settings or
        // output-language files, including those of other live sessions.
        if (
          this.config.getShellExecutionSandbox?.() ||
          session.getConfig().getShellExecutionSandbox?.()
        ) {
          return childResult(SERVE_CONTROL_EXT_METHODS.sessionLanguage, {
            language: resolvedLanguage,
            outputLanguage: null,
            refreshed: false,
          });
        }

        try {
          this.settings.setValue(
            SettingScope.User,
            'general.language',
            language,
          );
        } catch (err) {
          debugLogger.warn('Failed to persist UI language setting:', err);
        }

        let outputLanguage: string | null = null;
        let refreshed = false;

        if (syncOutputLanguage) {
          const settingValue = resolveOutputLanguageOrPreserveAuto(language);

          let fileWriteOk = false;
          try {
            writeOutputLanguageAndRegisterPath(
              settingValue,
              session.getConfig(),
            );
            fileWriteOk = true;
          } catch (err) {
            debugLogger.warn('Failed to write output-language.md:', err);
          }

          if (fileWriteOk) {
            try {
              this.settings.setValue(
                SettingScope.User,
                'general.outputLanguage',
                settingValue,
              );
            } catch (err) {
              debugLogger.warn(
                'Failed to persist output language setting:',
                err,
              );
            }
            const allSessions = [...this.sessions.values()];
            const results = await Promise.allSettled(
              allSessions.map(async (s) => {
                const cfg = s.getConfig();
                if (!cfg.getOutputLanguageFilePath()) {
                  cfg.setOutputLanguageFilePath(getOutputLanguageFilePath());
                }
                await cfg.refreshHierarchicalMemory();
                await cfg.getLlmClient()?.refreshSystemInstruction();
              }),
            );
            const failedCount = results.filter(
              (r) => r.status === 'rejected',
            ).length;
            if (failedCount > 0) {
              debugLogger.warn(
                `Language refresh failed for ${failedCount}/${results.length} session(s)`,
              );
            }
            refreshed = results.length === 0 || failedCount === 0;
          }
          outputLanguage = fileWriteOk ? settingValue : null;
        }

        return childResult(SERVE_CONTROL_EXT_METHODS.sessionLanguage, {
          language: resolvedLanguage,
          outputLanguage,
          refreshed,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.userLanguage: {
        // Sessionless counterpart of `sessionLanguage`. The daemon process
        // already persisted `general.language` / `general.outputLanguage`
        // and the global output-language.md before fanning out, so this
        // handler performs no settings or file writes — doing them here
        // would race the daemon and sibling runtimes on the shared user
        // settings file. Project-bound output-language files are left
        // alone: those sessions keep their override.
        const language = params['language'];
        const syncOutputLanguage = params['syncOutputLanguage'] === true;

        const allowedLanguages = [
          ...SUPPORTED_LANGUAGES.map((l) => l.code),
          'auto',
        ];
        if (
          typeof language !== 'string' ||
          !allowedLanguages.includes(language)
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid language; must be one of: ${allowedLanguages.join(', ')}`,
          );
        }

        const outputOnly =
          params['scope'] === 'workspace' && params['outputOnly'] === true;
        try {
          if (!outputOnly) await setLanguageAsync(language);
        } catch (err) {
          debugLogger.warn('setLanguageAsync failed:', err);
          throw new RequestError(
            -32603,
            `Failed to switch UI language: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const resolvedLanguage = getCurrentLanguage();

        // Pick up what the daemon just persisted so this process stops
        // serving a stale merged view.
        this.settings.reloadScopeFromDisk(SettingScope.User);
        if (params['scope'] === 'workspace') {
          this.settings.reloadScopeFromDisk(SettingScope.Workspace);
        }

        // UI-language-only switches do not change the system instruction;
        // refresh sessions only when the output language moved.
        let sessions = 0;
        let failed = 0;
        if (syncOutputLanguage) {
          const allSessions = [...this.sessions.values()];
          const results = await Promise.allSettled(
            allSessions.map(async (s) => {
              const cfg = s.getConfig();
              if (outputOnly) {
                if (cfg.getBareMode() || cfg.isSafeMode()) return;
                const projectFile = path.join(
                  cfg.storage.getQwenDir(),
                  'output-language.md',
                );
                cfg.setOutputLanguageFilePath(
                  (await fs.stat(projectFile).catch(() => undefined))?.isFile()
                    ? projectFile
                    : getOutputLanguageFilePath(),
                );
              }
              await cfg.refreshHierarchicalMemory();
              await cfg.getLlmClient()?.refreshSystemInstruction();
            }),
          );
          sessions = results.length;
          failed = results.filter((r) => r.status === 'rejected').length;
          if (failed > 0) {
            debugLogger.warn(
              `User language refresh failed for ${failed}/${results.length} session(s)`,
            );
          }
        }

        return childResult(SERVE_CONTROL_EXT_METHODS.userLanguage, {
          language: resolvedLanguage,
          sessions,
          failed,
        });
      }
      case SKIP_RETRY_DELAY_EXT_METHOD: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const skipped = this.sessionOrThrow(sessionId).skipRetryDelay();
        return childResult(SKIP_RETRY_DELAY_EXT_METHOD, { skipped });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionChapterTitle:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionChapterTitle,
          await handleChapterTitle(params, this.sessionOrThrow.bind(this)),
        );
      case SERVE_CONTROL_EXT_METHODS.sessionRecap:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionRecap,
          await handleSessionRecap(
            { sessionOrThrow: (id) => this.sessionOrThrow(id) },
            params,
          ),
        );
      case SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
          await handleSessionTitleSuggest(
            {
              workspaceConfig: this.config,
              hostExecutionEngine: this.hostExecutionEngine,
              controllers: this.sessionTitleSuggestionControllers,
              getLiveSession: (id) => this.sessions.get(id),
              runWithPinnedRuntimeBaseDir: (c, f) =>
                this.runWithPinnedRuntimeBaseDirForRequest(c, f),
            },
            params,
          ),
        );
      case SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel:
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel,
          cancelSessionTitleSuggestion(
            this.sessionTitleSuggestionControllers,
            params,
          ),
        );
      case SERVE_CONTROL_EXT_METHODS.sessionGenerationStart: {
        const sessionId = params['sessionId'];
        const requestId = params['requestId'];
        const prompt = params['prompt'];
        const purpose = params['purpose'];
        if (
          typeof sessionId !== 'string' ||
          typeof requestId !== 'string' ||
          typeof prompt !== 'string' ||
          prompt.trim().length === 0 ||
          Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES ||
          (purpose !== undefined && purpose !== 'btw') ||
          (purpose === 'btw' && prompt.length > BTW_MAX_INPUT_LENGTH)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid generation request',
          );
        }
        if (this.generationControllers.has(requestId)) {
          throw RequestError.invalidParams(
            undefined,
            'Duplicate generation requestId',
          );
        }

        const session = this.sessionOrThrow(sessionId);
        const controller = new AbortController();
        this.generationControllers.set(requestId, { sessionId, controller });
        const result = await runCancellableGeneration({
          controller,
          timeoutMs:
            purpose === 'btw' ? BTW_STREAM_TIMEOUT_MS : GENERATION_TIMEOUT_MS,
          label: `[ACP] session generation cancelled: sessionId=${sessionId} requestId=${requestId}`,
          cancelledFields: { sessionId, requestId },
          logger: debugLogger,
          run: async (signal) => {
            const emit = (event: BtwGenerationEvent) =>
              notifyDaemon(
                this.connection,
                CHILD_NOTIFICATIONS.sessionGenerationEvent,
                { v: 1, sessionId, requestId, event },
              );
            const generated =
              purpose === 'btw'
                ? await executeBtwGeneration(
                    session.getConfig(),
                    prompt,
                    signal,
                    emit,
                  )
                : await executeGeneration(
                    session.getConfig(),
                    requestId,
                    prompt,
                    signal,
                    emit,
                  );
            return { sessionId, requestId, ...generated };
          },
          onCleanup: () => {
            this.generationControllers.delete(requestId);
          },
        });
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
          result,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel: {
        const sessionId = params['sessionId'];
        const requestId = params['requestId'];
        if (typeof sessionId !== 'string' || typeof requestId !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid generation cancellation request',
          );
        }
        const generation = this.generationControllers.get(requestId);
        const cancelled = generation?.sessionId === sessionId;
        if (cancelled) {
          generation.controller.abort(CLIENT_GENERATION_CANCEL_REASON);
          this.generationControllers.delete(requestId);
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel, {
          sessionId,
          requestId,
          cancelled,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionBtw: {
        const sessionId = sessionIdOf(params);
        const question = params['question'];
        if (
          typeof question !== 'string' ||
          !question.trim() ||
          question.length > BTW_MAX_INPUT_LENGTH
        ) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid or missing question (max ${BTW_MAX_INPUT_LENGTH} chars)`,
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const childSignal = AbortSignal.timeout(BTW_CHILD_TIMEOUT_MS);
        const result = await getBtwSession(session.getConfig()).ask(
          question.trim(),
          { signal: childSignal },
        ).done;
        if (result.kind === 'cancelled' && childSignal.aborted) {
          throw RequestError.internalError(
            undefined,
            'Side question timed out after 55s',
          );
        }
        if (result.kind === 'failed') throw result.cause;
        if (result.kind === 'unavailable') {
          debugLogger.debug(`btw: no cacheSafeParams for session=${sessionId}`);
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionBtw, {
          sessionId,
          answer:
            result.kind === 'answered'
              ? result.response
              : result.kind === 'tool-call'
                ? formatBtwToolCallNotice(result.toolName)
                : null,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionForkAgent: {
        if (
          this.managedToolInvocationGuard &&
          this.externalToolGuardProviderAttached
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Managed external tool guard v1 does not support /fork.',
          );
        }
        const sessionId = sessionIdOf(params);
        const directive =
          typeof params['directive'] === 'string' ? params['directive'] : '';
        const trimmed = directive.trim();
        if (!trimmed) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing directive',
          );
        }

        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        if (!config.getModel()) {
          throw RequestError.invalidParams(undefined, 'No model configured.');
        }

        let hasHistory = false;
        try {
          hasHistory =
            (config.getLlmClient().getHistoryShallow() ?? []).length > 0;
        } catch (error) {
          debugLogger.debug('Failed to read history before /fork:', error);
        }
        if (!hasHistory) {
          throw RequestError.invalidParams(
            undefined,
            'Cannot fork before the first conversation turn.',
          );
        }

        const agentTool = config.getToolRegistry().getTool(ToolNames.AGENT);
        if (!agentTool) {
          throw RequestError.invalidParams(
            undefined,
            'The agent tool is unavailable; cannot fork.',
          );
        }

        const description = deriveForkDescription(trimmed);
        const agentParams: AgentParams = {
          description,
          prompt: trimmed,
          subagent_type: FORK_SUBAGENT_TYPE,
          run_in_background: true,
        };
        const result = await agentTool
          .build(agentParams)
          .execute(new AbortController().signal);
        if (hasFailedDisplayStatus(result?.returnDisplay)) {
          const reason =
            typeof result.llmContent === 'string' && result.llmContent.trim()
              ? result.llmContent.trim()
              : 'the background agent could not be started.';
          throw RequestError.invalidParams(
            undefined,
            `Failed to launch fork: ${reason}`,
          );
        }

        try {
          config.getLlmClient().addHistory({
            role: 'user',
            parts: [
              {
                text: `User launched a background fork via /fork. Directive (truncated): ${truncateForkDirectiveForHistory(
                  trimmed,
                )}`,
              },
            ],
          });
        } catch (error) {
          debugLogger.debug('Failed to record fork event in history:', error);
        }

        return childResult(SERVE_CONTROL_EXT_METHODS.sessionForkAgent, {
          sessionId,
          description,
          launched: true,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionModRow: {
        const sessionId = sessionIdOf(params);
        return childResult(
          method,
          await this.sessionOrThrow(sessionId).askModRow(
            params['component'],
            params['props'],
          ),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionShellHistory: {
        const sessionId = sessionIdOf(params);
        const command = params['command'];
        if (typeof command !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing command',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const llmClient = config.getLlmClient()!;
        const outputText =
          typeof params['output'] === 'string' ? params['output'] : '';
        llmClient.addHistory({
          role: 'user',
          parts: [
            {
              text: `I ran the following shell command:\n\`\`\`sh\n${command}\n\`\`\`\n\nThis produced the following result:\n\`\`\`\n${outputText}\n\`\`\``,
            },
          ],
        });
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
          sessionId,
          injected: true,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTaskCancel: {
        const sessionId = sessionIdOf(params);
        const taskId = params['taskId'];
        if (typeof taskId !== 'string' || taskId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing taskId',
          );
        }
        const source = params['source'];
        if (source !== undefined && source !== 'cron' && source !== 'wakeup') {
          throw RequestError.invalidParams(
            undefined,
            'source must be "cron" or "wakeup"',
          );
        }
        const taskKind = params['taskKind'];
        if (
          taskKind !== 'agent' &&
          taskKind !== 'shell' &&
          taskKind !== 'monitor' &&
          taskKind !== 'workflow' &&
          taskKind !== 'cron'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'taskKind must be "agent", "shell", "monitor", "workflow", or "cron"',
          );
        }
        if (taskKind !== 'cron' && source !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'source is valid only for taskKind "cron"',
          );
        }
        debugLogger.info(
          `sessionTaskCancel requested sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind}`,
        );
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const answer = (result: SessionTaskCancelResult) =>
          childResult(SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, result);
        switch (taskKind) {
          case 'agent': {
            const task = config.getBackgroundTaskRegistry().get(taskId);
            if (
              !task ||
              (task.status !== 'running' && task.status !== 'paused')
            ) {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return answer({ cancelled: false, reason, status: task?.status });
            }
            if (task.status === 'paused') {
              config.getBackgroundTaskRegistry().abandon(taskId);
            } else {
              config.getBackgroundTaskRegistry().cancel(taskId);
            }
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return answer({ cancelled: true, status: task.status });
          }
          case 'shell': {
            const task = config.getBackgroundShellRegistry().get(taskId);
            if (!task || task.status !== 'running') {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return answer({ cancelled: false, reason, status: task?.status });
            }
            config.getBackgroundShellRegistry().requestCancel(taskId);
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return answer({ cancelled: true, status: task.status });
          }
          case 'monitor': {
            const task = config.getMonitorRegistry().get(taskId);
            if (!task || task.status !== 'running') {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return answer({ cancelled: false, reason, status: task?.status });
            }
            config.getMonitorRegistry().cancel(taskId);
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return answer({ cancelled: true, status: task.status });
          }
          case 'workflow': {
            if (!this.canUseWorkflowControls(config)) {
              return answer({ cancelled: false, reason: 'disabled' });
            }
            const registry = config.getWorkflowRunRegistry();
            const task = registry.get(taskId);
            // A reserved-but-unregistered run has no entry yet: the runner
            // is still loading its script or replaying its journal. The
            // liveness gate already treats that window as live; cancel
            // must too, or the client is told "not_found" about a run it
            // can see starting, and cannot stop it until it registers.
            // A retry reuses its runId, so during ITS starting window the
            // old terminal entry is still there — a live reservation
            // shadowed by a terminal entry is the same starting run, not
            // a "not_running" one.
            if (
              (!task || isTerminalWorkflowStatus(task.status)) &&
              registry.isStarting?.(taskId)
            ) {
              registry.cancelStarting(taskId);
              debugLogger.info(
                `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=starting`,
              );
              return answer({ cancelled: true, status: 'cancelled' });
            }
            if (
              !task ||
              (task.status !== 'running' &&
                task.status !== 'pausing' &&
                task.status !== 'paused')
            ) {
              const reason = task ? 'not_running' : 'not_found';
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} reason=${reason} status=${task?.status ?? 'missing'}`,
              );
              return answer({ cancelled: false, reason, status: task?.status });
            }
            const handle = registry.getHandle(taskId);
            registry.cancel(taskId, Date.now());
            if (handle) await handle.completion;
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} status=${task.status}`,
            );
            return answer({ cancelled: true, status: task.status });
          }
          case 'cron': {
            if (!config.isCronEnabled?.()) {
              return answer({ cancelled: false, reason: 'disabled' });
            }
            const scheduler = config.getCronScheduler?.();
            const candidates =
              scheduler
                ?.list?.()
                .filter(
                  (item) =>
                    item.id === taskId &&
                    (source === undefined ||
                      (source === 'wakeup'
                        ? item.cronExpr === '@wakeup'
                        : item.cronExpr !== '@wakeup')),
                ) ?? [];
            const job =
              candidates.find((item) => !item.durable) ??
              candidates.find((item) => item.durable);
            if (!job) {
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} source=${source ?? 'legacy'} reason=not_found`,
              );
              return answer({ cancelled: false, reason: 'not_found' });
            }
            if (job.durable) {
              debugLogger.info(
                `sessionTaskCancel skipped sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} source=${source ?? 'legacy'} reason=not_session_scoped`,
              );
              return answer({ cancelled: false, reason: 'not_session_scoped' });
            }
            if (
              source === undefined &&
              candidates.filter((item) => !item.durable).length > 1
            ) {
              return answer({ cancelled: false, reason: 'ambiguous' });
            }
            const deleted =
              job.cronExpr === '@wakeup'
                ? scheduler!.cancelWakeup(taskId)
                : scheduler!.cancelSessionCron(taskId);
            if (deleted && job.cronExpr === '@wakeup') {
              this.activeWorkReporter?.notifyChanged();
            }
            debugLogger.info(
              `sessionTaskCancel completed sessionId=${sessionId} taskId=${taskId} taskKind=${taskKind} deleted=${deleted}`,
            );
            return answer({ cancelled: deleted });
          }
          default: {
            const exhaustive: never = taskKind;
            throw new Error(`Unhandled task kind: ${exhaustive}`);
          }
        }
      }
      case SERVE_CONTROL_EXT_METHODS.retryVideoDownload: {
        const { sessionId, taskId } = params;
        const validId = (id: unknown): id is string =>
          typeof id === 'string' && id.length > 0;
        if (!validId(sessionId) || !validId(taskId)) {
          throw RequestError.invalidParams(
            undefined,
            'Expected sessionId and taskId',
          );
        }
        const config = this.sessionOrThrow(sessionId).getConfig();
        const canRetry =
          config.isTrustedFolder() &&
          config
            .getVideoTaskManager()
            .list()
            .some((task) => task.taskId === taskId && task.canRetry);
        return childResult(SERVE_CONTROL_EXT_METHODS.retryVideoDownload, {
          retried:
            canRetry &&
            (await config.getVideoTaskManager().retryDownload(taskId)),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction: {
        const sessionId = sessionIdOf(params);
        const taskId = params['taskId'];
        if (typeof taskId !== 'string' || taskId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing taskId',
          );
        }
        const budgeted = params['action'] === 'run-saved-with-budget';
        if (!budgeted && params['budget'] !== undefined) {
          throw RequestError.invalidParams(
            { errorKind: 'workflow_invalid_params' },
            'A budget requires run-saved-with-budget',
          );
        }
        const action = budgeted ? 'run-saved' : params['action'];
        if (
          action !== 'pause' &&
          action !== 'resume' &&
          action !== 'retry' &&
          action !== 'rerun' &&
          action !== 'delete-history' &&
          action !== 'run-saved' &&
          action !== 'save-copy' &&
          action !== 'preview-run' &&
          action !== 'save-run' &&
          action !== 'run-script'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'action must be "pause", "resume", "retry", "rerun", "delete-history", "preview-run", "save-run", "run-saved", "run-saved-with-budget", "save-copy", or "run-script"',
          );
        }
        // What the two start actions run with. A retry or rerun replays the
        // original run's own args and `sourceRef` — that is what keeps it the
        // same run — so anything sent alongside those actions is ignored.
        const startInput: Omit<WorkflowParams, 'run_in_background'> = {
          // `args` is any JSON value, `null` included, so presence decides.
          ...(Object.hasOwn(params, 'args') ? { args: params['args'] } : {}),
          ...(params['sourceRef'] !== undefined
            ? { sourceRef: params['sourceRef'] as WorkflowSourceRef }
            : {}),
        };
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const answer = (result: SessionWorkflowTaskActionResult) =>
          childResult(
            SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
            result,
          );
        if (!this.canUseWorkflowControls(config)) {
          return answer({ changed: false });
        }
        if (action === 'save-copy') {
          return answer(
            await saveWorkflowCopy(
              config,
              taskId,
              params['script'],
              listSavedWorkflows,
              () => this.canUseWorkflowControls(config),
            ),
          );
        }
        if (action === 'preview-run' || action === 'save-run') {
          return answer(
            await captureWorkflowWithLock(
              config,
              taskId,
              action,
              params['capture'],
              () => session.getUnpersistedWorkflowHistory(),
            ),
          );
        }
        // `taskId` is a run id for the control actions, a definition name for
        // `run-saved` and the caller's own start key for `run-script`. Each
        // namespace claims separately, so one cannot block another; within a
        // namespace, a second concurrent start of the same key is refused.
        const mutationClaim =
          action === 'run-saved'
            ? getWorkflowTaskMutationKey(config, taskId, 'saved')
            : action === 'run-script'
              ? getWorkflowTaskMutationKey(config, taskId, 'script')
              : getWorkflowTaskMutationKey(config, taskId);
        if (action === 'delete-history') {
          // Recovery treats a held mutation lock as a live run.
          await claimInterruptedWorkflowRun(config, taskId);
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const changed = await session.deleteWorkflowHistory(taskId);
              if (changed) {
                // Every session shares the one store: drop the sibling
                // registries' terminal entries too, or a retry from a
                // sibling re-persists the just-deleted run — and mark the
                // deletion in each sibling's history, or a sibling refresh
                // that began reading the directory before this delete
                // landed merges the stale listing and republishes the run.
                for (const [siblingId, sibling] of this.sessions) {
                  if (siblingId === sessionId) continue;
                  sibling
                    .getConfig()
                    .getWorkflowRunRegistry()
                    .removeTerminal(taskId);
                  sibling.noteExternalWorkflowDeletion(taskId);
                }
              }
              return { changed };
            },
          );
          if (!attempt.acquired) {
            return answer({ changed: false });
          }
          return answer(attempt.value);
        }
        const registry = config.getWorkflowRunRegistry();
        if (action === 'run-saved') {
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const savedWorkflow = (
                await listSavedWorkflows(config).catch((error: unknown) => {
                  debugLogger.warn(
                    'Saved workflow discovery failed while starting a saved workflow:',
                    error,
                  );
                  return [];
                })
              ).find((entry) => entry.name === taskId);
              if (!savedWorkflow) return { changed: false };
              const workflowTool = config
                .getToolRegistry()
                .getTool(ToolNames.WORKFLOW);
              if (!isSessionOwnedWorkflowTool(workflowTool)) {
                throw RequestError.invalidParams(
                  undefined,
                  'The workflow tool is unavailable; cannot run this saved workflow.',
                );
              }
              const result = await startSessionOwnedWorkflow(
                workflowTool,
                { ...startInput, scriptPath: savedWorkflow.scriptPath },
                savedWorkflow.name,
                budgeted ? readRunBudget(params['budget'], config) : undefined,
              );
              const startedTask = result.workflowRunId
                ? registry.get(result.workflowRunId)
                : undefined;
              return startedTask
                ? {
                    changed: true,
                    status: startedTask.status,
                    taskId: startedTask.runId,
                  }
                : { changed: false };
            },
          );
          if (!attempt.acquired) {
            return answer({ changed: false });
          }
          return answer(attempt.value);
        }
        if (action === 'run-script') {
          const script = params['script'];
          if (typeof script !== 'string' || script.length === 0) {
            throw RequestError.invalidParams(
              { errorKind: 'workflow_invalid_params' },
              '`script` is required for the "run-script" action',
            );
          }
          const attempt = await tryWithWorkflowTaskMutation(
            mutationClaim,
            async () => {
              const workflowTool = config
                .getToolRegistry()
                .getTool(ToolNames.WORKFLOW);
              if (!isSessionOwnedWorkflowTool(workflowTool)) {
                throw RequestError.invalidParams(
                  undefined,
                  'The workflow tool is unavailable; cannot run this script.',
                );
              }
              const result = await startSessionOwnedWorkflow(
                workflowTool,
                { ...startInput, script },
                // No definition name: a caller-supplied script is named by its
                // own `export const meta`, which is where the run's label
                // comes from when no saved workflow backs it.
                undefined,
              );
              const startedTask = result.workflowRunId
                ? registry.get(result.workflowRunId)
                : undefined;
              return startedTask
                ? {
                    changed: true,
                    status: startedTask.status,
                    taskId: startedTask.runId,
                  }
                : { changed: false };
            },
          );
          if (!attempt.acquired) {
            return answer({ changed: false });
          }
          return answer(attempt.value);
        }
        const task = registry.get(taskId);
        if (!task && (action === 'retry' || action === 'rerun')) {
          return answer(
            await this.restartWorkflowRunFromHistory(
              sessionId,
              config,
              action,
              taskId,
              mutationClaim,
            ),
          );
        }
        if (!task) return answer({ changed: false });
        if (action === 'retry' || action === 'rerun') {
          // A retry reuses its runId over the one journal/snapshot store
          // every session shares, so "failed with no handle" in THIS
          // session's registry is not enough: a sibling may have retried
          // it already and be running it now — the task-global claim is
          // released as soon as the background start returns, while the
          // run is still live. Two runners on one runId interleave the
          // journal and race the snapshot write. Checked synchronously
          // beside canStart — no await precedes the claim — so the answer
          // cannot go stale before the claim is taken.
          const liveElsewhere =
            action === 'retry' &&
            (registry.isStarting?.(taskId) === true ||
              this.isWorkflowRunLiveOutsideSession(sessionId, taskId));
          const canStart =
            action === 'retry'
              ? task.status === 'failed' &&
                !registry.getHandle(taskId) &&
                !liveElsewhere
              : task.status === 'completed' ||
                task.status === 'failed' ||
                task.status === 'cancelled';
          const savedScriptPath = task.scriptPath;
          if (!canStart || (!task.script && !savedScriptPath)) {
            return answer({ changed: false, status: task.status });
          }
          const attempt = await tryWithWorkflowTaskMutation(mutationClaim, () =>
            this.startWorkflowRestart(config, action, {
              runId: task.runId,
              status: task.status,
              script: task.script,
              ...(savedScriptPath ? { scriptPath: savedScriptPath } : {}),
              args: task.args,
              ...(task.sourceRef ? { sourceRef: task.sourceRef } : {}),
              ...(task.workflowName ? { workflowName: task.workflowName } : {}),
            }),
          );
          if (!attempt.acquired) {
            return answer({ changed: false, status: task.status });
          }
          return answer(attempt.value);
        }
        const changed =
          action === 'pause' ? registry.pause(taskId) : registry.resume(taskId);
        return answer({ changed, status: task.status });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalClear: {
        const sessionId = sessionIdOf(params);
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        let runtime;
        try {
          runtime = await config.getGoalRuntimeReady();
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
          // No persistence means no goal to clear. Answering honestly beats
          // failing the request: `general.chatRecording: false` is a config
          // choice, and a sticky `recoveryError` from a malformed transcript
          // record would otherwise break clear for this session forever.
          debugLogger.info(
            `sessionGoalClear sessionId=${sessionId} cleared=false (goal persistence unavailable)`,
          );
          return childResult(SERVE_CONTROL_EXT_METHODS.sessionGoalClear, {
            cleared: false,
            condition: undefined,
            snapshot: emptyGoalSnapshot(),
          });
        }
        const before = runtime.getSnapshot();
        const goal = before.goal;
        const response = goal
          ? await runtime.dispatch({
              action: 'clear',
              expectedGoalId: goal.goalId,
              expectedRevision: goal.revision,
            })
          : { snapshot: before };
        debugLogger.info(
          `sessionGoalClear sessionId=${sessionId} cleared=${!!goal} objective=${goal?.objective ?? '(none)'}`,
        );
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionGoalClear, {
          cleared: !!goal,
          condition: goal?.objective,
          snapshot: response.snapshot,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalControl: {
        const sessionId = sessionIdOf(params);
        const request = parseGoalControlRequest(params['request']);
        if (!request) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing Goal control request',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const response = await dispatchGoalControl(
          session.getConfig(),
          request,
        );
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionGoalControl, {
          snapshot: response.snapshot,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionGoalGet: {
        const sessionId = sessionIdOf(params);
        const session = this.sessionOrThrow(sessionId);
        let snapshot: GoalSnapshotV2;
        try {
          snapshot = (
            await session.getConfig().getGoalRuntimeReady()
          ).getSnapshot();
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
          // A session that cannot persist goals has no goal, which is a
          // perfectly describable state. Rejecting instead would make
          // `GET /goals` drop this session on every poll and report it as
          // unreachable, which reads as a wedged child rather than a config.
          snapshot = emptyGoalSnapshot();
        }
        const activeGoal =
          snapshot.goal?.status === 'active' ? snapshot.goal : null;
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionGoalGet, {
          snapshot,
          active: activeGoal
            ? {
                condition: activeGoal.objective,
                iterations: activeGoal.turnCount,
                setAt: activeGoal.createdAt,
                ...(activeGoal.lastReason !== undefined
                  ? { lastReason: activeGoal.lastReason }
                  : {}),
              }
            : null,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionTurnStatus: {
        const sessionId = params['sessionId'];
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        const rawPromptId = params['promptId'];
        if (
          rawPromptId !== undefined &&
          (typeof rawPromptId !== 'string' || rawPromptId.length === 0)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing promptId',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const answer = (turnResult: TurnResultRecordPayload | null) =>
          childResult(method, { v: 1, sessionId, turnResult });
        const readSettledTurnResult = async () => {
          try {
            await session.getConfig().getChatRecordingService()?.flush();
          } catch {
            // Read the last durable snapshot after a best-effort flush.
          }
          let reader: SessionTranscriptReader | undefined;
          try {
            reader = new SessionTranscriptReader(cwd);
            const turnResult = await findSettledTurnResult(
              reader,
              sessionId,
              typeof rawPromptId === 'string' ? rawPromptId : undefined,
              cwd,
            );
            return answer(turnResult ?? null);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              // Transcript file not written yet (no settled turn
              // persisted). Scoped to the read so an unrelated ENOENT
              // (settings/runtime resolution) still surfaces.
              return answer(null);
            }
            if (
              error instanceof SessionTranscriptSnapshotUnavailableError &&
              reader
            ) {
              try {
                const transcript = await fs.stat(
                  reader.getSessionFilePath(sessionId),
                );
                if (transcript.size === 0) {
                  return answer(null);
                }
              } catch (statError) {
                if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
                  return answer(null);
                }
              }
            }
            if (error instanceof InvalidSessionTranscriptCursorError) {
              throw new RequestError(-32602, error.message, {
                errorKind: 'invalid_transcript_cursor',
              });
            }
            if (error instanceof SessionTranscriptSnapshotUnavailableError) {
              throw new RequestError(-32010, error.message, {
                errorKind: 'transcript_snapshot_unavailable',
                sessionId,
              });
            }
            if (error instanceof SessionTranscriptTooLargeError) {
              throw new RequestError(-32011, error.message, {
                errorKind: 'transcript_too_large',
                sessionId,
                snapshotSize: error.snapshotSize,
                maxBytes: error.maxBytes,
                ...(error.dimension !== 'snapshot'
                  ? { dimension: error.dimension }
                  : {}),
                ...(error.measuredBytes !== undefined
                  ? { measuredBytes: error.measuredBytes }
                  : {}),
                ...(error.retryable !== undefined
                  ? { retryable: error.retryable }
                  : {}),
              });
            }
            if (error instanceof SessionTranscriptPageTooLargeError) {
              throw new RequestError(-32012, error.message, {
                errorKind: 'transcript_page_too_large',
                sessionId,
                pageBytes: error.pageBytes,
                maxBytes: error.maxBytes,
              });
            }
            throw error;
          }
        };
        return await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          readSettledTurnResult,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered: {
        return childResult(method, {
          flushed: await flushRecoveredShellReports(
            params['sessionId'],
            params['taskIds'],
            (sessionId) =>
              this.sessions
                .get(normalizeSessionIdForLookup(sessionId))
                ?.getConfig(),
          ),
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionFeedback: {
        const sessionId = sessionIdOf(params);
        const promptId = params['promptId'];
        if (typeof promptId !== 'string' || promptId.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing promptId',
          );
        }
        const rating = params['rating'];
        if (rating !== 'up' && rating !== 'down') {
          throw RequestError.invalidParams(
            undefined,
            "`rating` must be 'up' or 'down'",
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const settings = loadSessionSettings(
          this.config.getTargetDir(),
          sessionWorkspaceRoot(config),
        );
        if (settings.merged.ui?.enableUserFeedback === false) {
          return childResult(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
            recorded: false,
          });
        }
        // Explicit enum mapping: the TUI dialog casts its option ordinals
        // (GOOD:1, BAD:2, FINE:3) straight into this BAD=1/FINE=2/GOOD=3
        // enum, rotating every rating. Never reuse that cast here.
        const mappedRating =
          rating === 'up' ? UserFeedbackRating.GOOD : UserFeedbackRating.BAD;
        logUserFeedback(
          config,
          new UserFeedbackEvent(
            config.getSessionId(),
            mappedRating,
            config.getModel(),
            config.getApprovalMode(),
            promptId,
          ),
        );
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
          recorded: true,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.sessionContinue: {
        const sessionId = sessionIdOf(params);
        const session = this.sessionOrThrow(sessionId);
        const result = await session.continueLastTurn(
          typeof params['confirmCancellation'] === 'string'
            ? params['confirmCancellation']
            : undefined,
        );
        debugLogger.info(
          `sessionContinue sessionId=${sessionId} accepted=${result.accepted} interruption=${result.interruption}`,
        );
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionContinue, result);
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd: {
        const request = readRuntimeMcpAddRequest(params);
        const result = await addRuntimeMcpServer(
          getRuntimeMcpManager(this.config),
          request,
        );
        await Promise.all(
          this.getActiveSessions().map(async (session) => {
            const sessionManager = session
              .getConfig()
              .getToolRegistry()
              ?.getMcpClientManager();
            if (!sessionManager) return;
            try {
              await sessionManager.addRuntimeMcpServer(
                request.name,
                request.config,
                request.runtimeClientId,
              );
            } catch (sessionErr) {
              debugLogger.warn(
                `workspaceMcpRuntimeAdd: failed to add runtime MCP server ` +
                  `'${request.name}' to active session ${session.getConfig().getSessionId()}: ` +
                  `${
                    sessionErr instanceof Error
                      ? sessionErr.message
                      : String(sessionErr)
                  }`,
              );
            }
          }),
        );
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
          result,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove: {
        const request = readRuntimeMcpRequest(params);
        const result = await getRuntimeMcpManager(
          this.config,
        ).removeRuntimeMcpServer(request.name, request.runtimeClientId);
        // Mirror of the add fan-out (#5626): the runtime server was also
        // registered on each active session's manager, so deregistering it
        // must tear it down there too — otherwise an active session keeps a
        // stale client-hosted server (and its WS-bound SDK transport) alive
        // after the extension is gone. Best-effort + additive: per-session
        // failures are logged, never failing the deregistration; no active
        // sessions ⇒ no-op.
        await Promise.all(
          this.getActiveSessions().map(async (session) => {
            const sessionManager = session
              .getConfig()
              .getToolRegistry()
              ?.getMcpClientManager();
            if (!sessionManager) return;
            try {
              await sessionManager.removeRuntimeMcpServer(
                request.name,
                request.runtimeClientId,
              );
            } catch (sessionErr) {
              debugLogger.warn(
                `workspaceMcpRuntimeRemove: failed to remove runtime MCP server ` +
                  `'${request.name}' from active session ${session.getConfig().getSessionId()}: ` +
                  `${
                    sessionErr instanceof Error
                      ? sessionErr.message
                      : String(sessionErr)
                  }`,
              );
            }
          }),
        );
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
          result,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd: {
        const session = this.sessionOrThrow(sessionIdOf(params));
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
          await addRuntimeMcpServer(
            getRuntimeMcpManager(session.getConfig()),
            readRuntimeMcpAddRequest(params),
            this.privateParentState === 'trusted' &&
              params['firstParty'] === true
              ? { firstParty: true }
              : undefined,
          ),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove: {
        const session = this.sessionOrThrow(sessionIdOf(params));
        const request = readRuntimeMcpRequest(params);
        const result = await getRuntimeMcpManager(
          session.getConfig(),
        ).removeRuntimeMcpServer(
          request.name,
          request.runtimeClientId,
          this.privateParentState === 'trusted' && params['firstParty'] === true
            ? { firstParty: true }
            : undefined,
        );
        return childResult(
          SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
          result,
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh: {
        const sessionId = params['sessionId'] as string;
        const rawRefreshBootstrap = params['refreshBootstrap'];
        const rawSkillsOnly = params['skillsOnly'];
        if (rawSkillsOnly !== undefined && typeof rawSkillsOnly !== 'boolean') {
          throw RequestError.invalidParams(
            undefined,
            'skillsOnly must be a boolean',
          );
        }
        const skillsOnly = rawSkillsOnly === true;
        if (
          rawRefreshBootstrap !== undefined &&
          typeof rawRefreshBootstrap !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'refreshBootstrap must be a boolean',
          );
        }
        const session = this.sessionOrThrow(sessionId);
        const config = session.getConfig();
        const extensionManager = config.getExtensionManager();
        const errors: unknown[] = [];
        const runRefresh = async (refresh: () => Promise<unknown>) => {
          try {
            await refresh();
          } catch (error) {
            errors.push(error);
          }
        };
        if (skillsOnly) {
          await runRefresh(async () => session.reloadSkillSettings());
        }
        await runRefresh(async () => await extensionManager.refreshCache());
        if (skillsOnly) {
          await runRefresh(
            async () =>
              await config
                .getSkillManager()
                ?.refreshCache({ throwOnError: true }),
          );
        } else {
          await runRefresh(async () => await extensionManager.refreshTools());
        }
        const bootstrapConfig = this.config;
        if (rawRefreshBootstrap !== false && bootstrapConfig !== config) {
          await runRefresh(
            async () => await this.refreshBootstrapExtensionStatus(skillsOnly),
          );
        }
        const discoveryConfig = this.workspaceMcpDiscoveryConfig;
        if (!skillsOnly && discoveryConfig && discoveryConfig !== config) {
          const discoveryExtensionManager =
            discoveryConfig.getExtensionManager();
          await runRefresh(
            async () => await discoveryExtensionManager.refreshCache(),
          );
          await runRefresh(
            async () => await discoveryExtensionManager.refreshTools(),
          );
        }
        await runRefresh(
          async () => await config.getLlmClient()?.refreshSystemInstruction(),
        );
        await runRefresh(async () =>
          skillsOnly
            ? await session.refreshSkillsFromSettings({
                reloadSettings: false,
                notifyConfigChanged: false,
              })
            : await session.sendAvailableCommandsUpdate(),
        );
        if (errors.length > 0) {
          const details = errors
            .map((error) =>
              error instanceof Error ? error.message : String(error),
            )
            .join('; ');
          throw new AggregateError(
            errors,
            `Extension runtime refresh failed: ${details}`,
          );
        }
        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
          { ok: true },
        );
      }
      case 'deleteSession': {
        const sessionId = params['sessionId'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        // Per-request settings, not the "latest loaded" this.settings cache:
        // another workspace's advanced.runtimeOutputDir would point this
        // destructive lookup at the wrong runtime root — silently returning
        // success:false for a session that exists, or deleting a stale
        // same-id copy under the wrong root.
        const success = await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          async (requestSettings) => {
            const worktreeRoot = requestSettings?.merged?.worktree?.root;
            const sessionService =
              worktreeRoot !== undefined
                ? new SessionService(cwd, { worktreeRoot })
                : new SessionService(cwd);
            return sessionService.removeSession(sessionId);
          },
        );
        if (success && !this.config.getShellExecutionSandbox?.()) {
          fireSessionDeleteHook(this.config, sessionId, debugLogger);
        }
        return { success };
      }
      case 'renameSession': {
        const sessionId = params['sessionId'] as string;
        const title = params['title'] as string;
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (!title || typeof title !== 'string') {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing title',
          );
        }
        if (title.length > SESSION_TITLE_MAX_LENGTH) {
          throw RequestError.invalidParams(
            undefined,
            `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
          );
        }
        // When the target session is currently live in this process, route
        // through its ChatRecordingService so the in-memory `currentCustomTitle`
        // stays in sync. Writing directly to disk via SessionService here
        // would leave the live recording's cache stale; the next title
        // re-anchor (every 32KB of writes) or finalize() would re-emit the
        // old title and silently revert the rename. The disk-only path
        // remains for the dead-session case (e.g., another client renaming
        // a session that isn't active in this process).
        const liveRecording = this.sessions
          .get(sessionId)
          ?.getConfig()
          .getChatRecordingService();
        if (liveRecording) {
          const ok = await liveRecording.recordCustomTitle(title, 'manual');
          return { success: ok };
        }
        // Per-request settings for the same reason as deleteSession above.
        const success = await this.runWithPinnedRuntimeBaseDirForRequest(
          cwd,
          async (requestSettings) => {
            const worktreeRoot = requestSettings?.merged?.worktree?.root;
            const sessionService =
              worktreeRoot !== undefined
                ? new SessionService(cwd, { worktreeRoot })
                : new SessionService(cwd);
            return sessionService.renameSession(sessionId, title);
          },
        );
        return { success };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete: {
        const sessionId = params['sessionId'];
        const snapshot = params['snapshot'];
        const groupIds = params['groupIds'];
        if (
          typeof sessionId !== 'string' ||
          !SESSION_ID_RE.test(sessionId) ||
          typeof snapshot !== 'string' ||
          snapshot.length === 0 ||
          !Array.isArray(groupIds) ||
          groupIds.length === 0 ||
          !groupIds.every((id) => typeof id === 'string' && id.length > 0) ||
          new Set(groupIds).size !== groupIds.length
        )
          throw new RequestError(-32602, 'Invalid message group selection', {
            errorKind: 'invalid_message_groups',
          });
        const session = this.sessions.get(sessionId);
        if (!session)
          throw RequestError.resourceNotFound(`session:${sessionId}`);
        if (this.hostExecutionEngine === 'managed')
          throw new RequestError(
            -32602,
            'Message deletion is unavailable for Managed sessions',
            { errorKind: 'session_message_deletion_unsupported' },
          );
        session.assertHistoryContextAvailable();
        if (!session.isTurnIdle())
          throw new RequestError(-32602, 'Session is busy processing a turn', {
            errorKind: 'session_busy',
          });
        return await this.runExclusiveHistoryMutation(sessionId, async () => {
          try {
            return childResult(
              SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
              await session.deleteMessageGroups({ snapshot, groupIds }),
            );
          } catch (error) {
            if (
              error instanceof Error &&
              'code' in error &&
              (error.code === 'conflict' ||
                error.code === 'invalid_groups' ||
                error.code === 'invalid_history' ||
                error.code === 'unsupported')
            )
              throw new RequestError(-32602, error.message, {
                errorKind:
                  error.code === 'conflict'
                    ? 'message_groups_conflict'
                    : error.code === 'unsupported'
                      ? 'session_message_deletion_unsupported'
                      : error.code === 'invalid_history'
                        ? 'message_history_invalid'
                        : 'invalid_message_groups',
              });
            throw error;
          }
        });
      }
      case 'rewindSession':
      case SERVE_CONTROL_EXT_METHODS.sessionRewind: {
        const sessionId = sessionIdOf(params, SESSION_ID_RE);
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }
        sandboxGuards.assertSandboxRewindAllowed(
          session.getConfig(),
          params['rewindFiles'],
        );

        // Fail fast like branch admission: the bridge bounds this RPC with a
        // timeout that races but cannot cancel queued work, so a rewind
        // admitted behind an active turn would still truncate history after
        // the client was told it failed. rewindToTurn re-checks inside the
        // gate.
        if (!session.isTurnIdle()) {
          throw new RequestError(
            -32602,
            'Cannot rewind while a prompt is running',
            {
              errorKind: 'session_busy',
            },
          );
        }

        // Validate request FORMAT synchronously at RPC entry so a malformed
        // rewind fails with a deterministic invalid_rewind_target instead of
        // queueing behind an active mutation and surfacing as a bridge
        // timeout (which for a destructive op means "may have executed").
        // Only the snapshot-index resolution needs the gate.
        const rawPromptId = params['promptId'];
        if (rawPromptId !== undefined && typeof rawPromptId !== 'string') {
          throw new RequestError(-32602, 'Invalid promptId format', {
            errorKind: 'invalid_rewind_target',
          });
        }
        const promptId =
          typeof rawPromptId === 'string' ? rawPromptId : undefined;
        let turnIndex: number | undefined = params['targetTurnIndex'] as
          | number
          | undefined;
        const resolveFromPromptId =
          promptId !== undefined &&
          (turnIndex === undefined || turnIndex === null);
        if (resolveFromPromptId) {
          const prefix = sessionId + '########';
          if (!promptId.startsWith(prefix)) {
            throw new RequestError(-32602, 'Invalid promptId format', {
              errorKind: 'invalid_rewind_target',
            });
          }
          const suffix = promptId.slice(prefix.length);
          if (!/^\d+$/.test(suffix)) {
            throw new RequestError(
              -32602,
              'Invalid promptId: non-numeric turn suffix',
              { errorKind: 'invalid_rewind_target' },
            );
          }
        } else if (!Number.isInteger(turnIndex) || (turnIndex as number) < 0) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing targetTurnIndex',
          );
        }

        return await this.runExclusiveHistoryMutation(sessionId, async () => {
          if (resolveFromPromptId) {
            // Derive turnIndex from the snapshot's position in the array,
            // NOT from the promptId suffix. Session.turn is monotonic and
            // does not reset on rewind, so after a rewind cycle the suffix
            // no longer matches the turn's position in the current history.
            const fhs = session.getConfig().getFileHistoryService();
            const snapshots = fhs.getSnapshots();
            const snapshotIdx = snapshots.findIndex(
              (s) => s.promptId === promptId,
            );
            if (snapshotIdx < 0) {
              throw new RequestError(
                -32602,
                'Snapshot not found for the given promptId',
                { errorKind: 'invalid_rewind_target' },
              );
            }
            turnIndex = snapshotIdx;
          }

          const rewindFiles = params['rewindFiles'] !== false;
          const historyBeforeRewind = session
            .captureHistorySnapshot()
            .map((content) => ({
              ...content,
              rewindId: getApiHistoryPromptId(content),
            }));
          let rewindResult;
          let releaseHistoryMutation: () => void;
          try {
            rewindResult = session.rewindToTurn(turnIndex as number, {
              rewindFiles,
            });
            releaseHistoryMutation = session.beginHistoryMutation();
          } catch (err) {
            if (err instanceof RequestError) {
              const msg = err.message;
              if (
                msg.includes('Cannot rewind while a prompt is running') ||
                msg.includes('Session is busy processing a turn')
              ) {
                throw new RequestError(err.code, msg, {
                  errorKind: 'session_busy',
                });
              }
              if (msg.includes('compressed or does not exist')) {
                throw new RequestError(err.code, msg, {
                  errorKind: 'invalid_rewind_target',
                });
              }
            }
            throw err;
          }

          try {
            let filesChanged: string[] = [];
            let filesFailed: string[] = [];
            if (rewindFiles && promptId) {
              const fhs = session.getConfig().getFileHistoryService();
              try {
                const fileResult = await fhs.rewind(promptId, true);
                filesChanged = fileResult.filesChanged;
                filesFailed = fileResult.filesFailed;
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                debugLogger.error(
                  `[ACP] File-history rewind failed for session=${sessionId} promptId=${promptId}: ${reason}`,
                );
                filesFailed = [`file-history-rewind: ${reason}`];
              }
            }
            let artifactSnapshot: unknown;
            let artifactSnapshotUnavailable: string | undefined;
            try {
              const config = session.getConfig();
              const recording = config.getChatRecordingService();
              await recording?.flush();
              const loadAuthoritative = () =>
                config.getSessionService().loadSession(sessionId);
              const sessionData = recording
                ? await recording.runWithWriteBarrier(loadAuthoritative)
                : await loadAuthoritative();
              if (sessionData === undefined) {
                artifactSnapshotUnavailable =
                  'session data unavailable after rewind';
              } else if (sessionData.artifactSnapshot) {
                artifactSnapshot = sessionData.artifactSnapshot;
              } else {
                // A successful reload with no artifact records is a valid empty
                // artifact timeline, distinct from an unavailable reload.
                artifactSnapshot = {
                  v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
                  sessionId,
                  sequence: 0,
                  artifacts: [],
                  tombstonedIds: [],
                  stickyEphemeralIds: [],
                  warnings: [],
                };
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              artifactSnapshotUnavailable =
                'artifact snapshot unavailable after rewind';
              debugLogger.warn(
                `[ACP] Failed to rebuild artifact snapshot after rewind for session=${sessionId}: ${reason}`,
              );
            }

            const result = {
              success: true,
              historyBeforeRewind,
              ...rewindResult,
              filesChanged,
              filesFailed,
              ...(artifactSnapshot ? { artifactSnapshot } : {}),
              ...(artifactSnapshotUnavailable
                ? { artifactSnapshotUnavailable }
                : {}),
            };
            return childResult(SERVE_CONTROL_EXT_METHODS.sessionRewind, result);
          } finally {
            releaseHistoryMutation();
          }
        });
      }
      case SESSION_LOAD_UPDATES_METHOD: {
        const sessionId = sessionIdOf(params, SESSION_ID_RE);

        const liveSession = this.sessions.get(sessionId);
        const turnIdleBeforeRead = liveSession?.isTurnIdle() ?? true;
        let replayConfig = this.config;
        let sessionData: ResumedSessionData | undefined;
        if (liveSession) {
          const config = liveSession.getConfig();
          await this.assertLiveSessionScope(
            config,
            loadSessionSettings(this.config.getTargetDir(), cwd),
            cwd,
          );
          const recording = config.getChatRecordingService();
          const loadAuthoritative = () =>
            config.getSessionService().loadSession(sessionId);
          sessionData = recording
            ? await recording.runWithWriteBarrier(loadAuthoritative)
            : await loadAuthoritative();
          replayConfig = config;
        } else {
          sessionData = await this.runWithPinnedRuntimeBaseDirForRequest(
            cwd,
            async (requestSettings) => {
              const worktreeRoot = requestSettings?.merged?.worktree?.root;
              const sessionService =
                worktreeRoot !== undefined
                  ? new SessionService(cwd, { worktreeRoot })
                  : new SessionService(cwd);
              return sessionService.loadSession(sessionId);
            },
          );
        }
        if (!sessionData?.conversation) {
          return childResult(SESSION_LOAD_UPDATES_METHOD, { updates: [] });
        }

        const replay = await collectHistoryReplayUpdates({
          sessionId,
          config: replayConfig,
          records: sessionData.conversation.messages,
          gaps: sessionData.historyGaps,
          cumulativeUsage: createReplayCumulativeUsage(),
          logger: debugLogger,
          // Read-only history dump never re-hangs the question. Skip
          // finalize only on load/resume that will actually restore.
          suppressRestoreAskUserQuestion: true,
          // Ungated read: unlike the live loadSession restore (whose gate
          // drains turns), a turn may still be running here, so guard on
          // turn activity instead of finalizing unconditionally (#9704).
          finalizeDangling: this.finalizeDanglingForRestore(
            liveSession,
            turnIdleBeforeRead,
          ),
        });

        return childResult(SESSION_LOAD_UPDATES_METHOD, {
          updates: replay.updates,
          startTime: sessionData.conversation.startTime,
          lastUpdated: sessionData.conversation.lastUpdated,
          // Signal to the client that replay aborted partway so it doesn't
          // render a truncated replay as the full conversation.
          ...(replay.replayError !== undefined
            ? { partial: true, replayError: replay.replayError }
            : {}),
        });
      }
      case 'restoreSessionHistory': {
        const sessionId = params['sessionId'] as string;
        const history = params['history'];
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing sessionId',
          );
        }
        if (!Array.isArray(history)) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid or missing history',
          );
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            `Session not found for id: ${sessionId}`,
          );
        }

        session.restoreHistory(history as Content[]);
        return { success: true };
      }
      case 'getAccountInfo': {
        const sessionId = params['sessionId'] as string | undefined;
        const session = sessionId ? this.sessions.get(sessionId) : undefined;
        const config = session ? session.getConfig() : this.config;
        const cfg = config.getContentGeneratorConfig();
        return {
          authType: cfg?.authType ?? config.getAuthType() ?? null,
          model: cfg?.model ?? config.getModel() ?? null,
          baseUrl: cfg?.baseUrl ? sanitizeProviderBaseUrl(cfg.baseUrl) : null,
          apiKeyEnvKey: cfg?.apiKeyEnvKey ?? null,
        };
      }
      case SERVE_CONTROL_EXT_METHODS.sessionBranch:
      case SERVE_CONTROL_EXT_METHODS.sessionSideTask: {
        const isSideTask = method === SERVE_CONTROL_EXT_METHODS.sessionSideTask;
        const sessionId = sessionIdOf(params, SESSION_ID_RE);
        const name = params['name'];
        const atRecordId = params['atRecordId'];
        const targetSessionId = params['targetSessionId'];
        if (atRecordId !== undefined && typeof atRecordId !== 'string') {
          throw RequestError.invalidParams(undefined, 'Invalid atRecordId');
        }
        if (
          targetSessionId !== undefined &&
          (typeof targetSessionId !== 'string' ||
            !UUID_V4_RE.test(targetSessionId))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Invalid targetSessionId',
          );
        }
        if (isSideTask && atRecordId !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'atRecordId is not supported for side tasks',
          );
        }
        if (isSideTask && targetSessionId !== undefined) {
          throw RequestError.invalidParams(
            undefined,
            'targetSessionId is not supported for side tasks',
          );
        }

        const sourceSession = this.sessions.get(sessionId);
        if (!sourceSession) {
          throw new RequestError(-32004, `Session not found: ${sessionId}`, {
            errorKind: 'session_not_found',
            sessionId,
          });
        }

        if (!isSideTask) {
          if (!sourceSession.isTurnIdle()) {
            throw new RequestError(
              -32602,
              'Cannot branch while a prompt is running',
              { errorKind: 'session_busy' },
            );
          }
          try {
            return await this.runExclusiveHistoryMutation(
              sessionId,
              async () => {
                await sourceSession.assertCanStartTurn();
                const releaseHistoryMutation =
                  sourceSession.beginHistoryMutation();
                try {
                  const sourceConfig = sourceSession.getConfig();
                  const recording = sourceConfig.getChatRecordingService();
                  const sessionService = sourceConfig.getSessionService();

                  const requestedName = normalizeRequestedBranchName(name);
                  const sourceCustomTitle =
                    requestedName === undefined
                      ? recording?.getCurrentCustomTitle()
                      : undefined;
                  const persistedDisplayName =
                    requestedName === undefined &&
                    sourceCustomTitle === undefined
                      ? await sessionService.getSessionDisplayName(sessionId)
                      : undefined;
                  const sourceDisplayName =
                    sourceCustomTitle ?? persistedDisplayName;
                  const derivedBaseName = sourceCustomTitle
                    ? normalizeDerivedBranchTitle(sourceCustomTitle)
                    : sourceDisplayName;
                  // A base that is empty, whitespace-only, or exactly a
                  // legacy `(Branch)`/`(Branch N)` token falls back to the
                  // session-id prefix here, while CLI /branch falls back to
                  // the first prompt. Deliberate: no picker name survives to
                  // anchor the family to, and one shared fallback would need
                  // a prompt-only display-name read on this route.
                  const baseName =
                    requestedName ??
                    (derivedBaseName?.trim() || undefined) ??
                    sessionId.slice(0, 8);

                  const title = await computeUniqueBranchTitle(
                    baseName,
                    sessionService,
                  );
                  const newSessionId = targetSessionId ?? randomUUID();
                  const fork = () =>
                    sessionService.forkSession(sessionId, newSessionId, {
                      title,
                      ...(atRecordId !== undefined ? { atRecordId } : {}),
                    });
                  if (recording) {
                    await recording.runWithWriteBarrier(fork);
                  } else {
                    await fork();
                  }
                  return childResult(SERVE_CONTROL_EXT_METHODS.sessionBranch, {
                    newSessionId,
                    title,
                    displayName: title,
                  });
                } finally {
                  releaseHistoryMutation();
                }
              },
            );
          } catch (error) {
            if (error instanceof BranchPointInvalidError) {
              throw new RequestError(-32009, error.message, {
                errorKind: 'branch_point_invalid',
                recordId: error.recordId,
              });
            }
            if (error instanceof SessionForkSourceUnavailableError) {
              throw new RequestError(-32004, error.message, {
                errorKind: 'session_not_found',
                sessionId: error.sessionId,
              });
            }
            throw error;
          }
        }

        const sourceConfig = sourceSession.getConfig();
        const recording = sourceConfig.getChatRecordingService();
        if (recording) await recording.flush();
        const sessionService = sourceConfig.getSessionService();
        const requestedName = normalizeRequestedBranchName(name);
        let title = requestedName;
        if (title === undefined) {
          const sourceCustomTitle = recording?.getCurrentCustomTitle();
          title = sourceCustomTitle
            ? (normalizeDerivedBranchTitle(sourceCustomTitle) ??
              sessionId.slice(0, 8))
            : sessionId.slice(0, 8);
        }
        const newSessionId = randomUUID();
        const fork = () =>
          sessionService.forkSession(sessionId, newSessionId, {
            source: {
              sourceType: 'side_task',
              sourceId: sessionId,
            },
            title,
          });
        if (recording) {
          await recording.runWithWriteBarrier(fork);
        } else {
          await fork();
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.sessionSideTask, {
          newSessionId,
          title,
          displayName: title,
        });
      }
      case 'qwen/settings/getCore': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = loadRequestSettings(settingsCwd);
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setCoreValue': {
        const key = params['key'];
        if (
          typeof key !== 'string' ||
          !QWEN_CORE_SETTING_KEYS.includes(key as QwenCoreSettingKey)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Unsupported Qwen setting key',
          );
        }
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = loadRequestSettings(settingsCwd);
        const settingKey = key as QwenCoreSettingKey;
        const normalizedValue = normalizeCoreSettingValue(
          settingKey,
          params['value'],
        );
        const scope = toSettingsScope(params['scope']);
        settings.setValue(scope, key, normalizedValue);
        if (settingKey === 'model.name') {
          // Selecting a model by id here can't disambiguate providers that
          // share that id, so clear the paired baseUrl disambiguator left by a
          // previous model-picker selection. Empty-string tombstone overrides a
          // lower-scope value on merge (undefined would be dropped from JSON).
          settings.setValue(scope, 'model.baseUrl', '');
        }
        if (
          settingKey === 'general.outputLanguage' &&
          typeof normalizedValue === 'string' &&
          scope === SettingScope.User
        ) {
          // output-language.md is a single global instruction file. Only a
          // user-scoped change should rewrite it; a workspace-scoped change is
          // persisted to the workspace settings file and must not clobber the
          // global file (which would silently affect every other workspace and
          // session).
          // The rule file is a best-effort mirror of the setting that
          // `setValue` already persisted above, so a filesystem failure here
          // must not fail the route and discard a change that did land.
          try {
            updateOutputLanguageFile(normalizedValue);
          } catch (err) {
            debugLogger.warn('Failed to write output-language.md:', err);
          }
        }
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setMcpServer': {
        const name = params['name'];
        if (typeof name !== 'string' || !name.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP server name is required',
          );
        }
        // Workspace-global write: the MCP status/apply routes
        // (`buildManagedWorkspaceMcpStatus`, `reloadWorkspaceMcpDiscovery`)
        // resolve only the bootstrap workspace, so a session-scoped write
        // here would be listed nowhere and applied never. Session-aware
        // resolution returns only once those routes share the coordinate.
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const existingServers = toRecord(existing['mcpServers']);
        const mcpServers = {
          ...existingServers,
          [name.trim()]: toStoredMcpServerConfig(
            restoreRedactedMcpSecrets(
              normalizeMcpServerConfig(params['server']),
              toRecord(existingServers[name.trim()]),
            ),
          ),
        };
        settings.setValue(settingScope, 'mcpServers', mcpServers);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/removeMcpServer': {
        const name = params['name'];
        if (typeof name !== 'string' || !name.trim()) {
          throw RequestError.invalidParams(
            undefined,
            'MCP server name is required',
          );
        }
        // Workspace-global write, same contract as setMcpServer above.
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const scope =
          settingScope === SettingScope.Workspace ? 'workspace' : 'user';
        const existing = readScopeSettings(settings, scope);
        const mcpServers = { ...toRecord(existing['mcpServers']) };
        delete mcpServers[name.trim()];
        settings.setValue(settingScope, 'mcpServers', mcpServers);
        // `setValue` already persisted to disk and recomputed the in-memory
        // merged view, so reloading from disk here is redundant I/O.
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setHook': {
        const event = params['event'];
        if (!isHookEvent(event)) {
          throw RequestError.invalidParams(undefined, 'Invalid hook event');
        }
        // Workspace-global write: the workspaceHooks status route reports the
        // bootstrap Config's live hook registry, so a session-scoped write
        // would diverge from what is reported and applied.
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const hooksRoot = {
          ...toRecord(settings.forScope(settingScope).originalSettings.hooks),
        };
        const eventHooks = Array.isArray(hooksRoot[event])
          ? [...(hooksRoot[event] as unknown[])]
          : [];
        const incomingHook = normalizeHookDefinition(params['hook']);
        const index = params['index'];
        // Only replace when the index points at an existing entry. An
        // out-of-range index would create sparse-array holes that serialize to
        // `null` in settings.json and corrupt hook loading, so treat it (and a
        // missing/negative index) as an append.
        const isReplace =
          typeof index === 'number' &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < eventHooks.length;
        // Restore any `__redacted__` env/header values the client echoed back
        // from getCore against the hook being replaced, so masking on read
        // never persists the sentinel over a real secret.
        const hook = restoreRedactedHookSecrets(
          incomingHook,
          isReplace ? toRecord(eventHooks[index as number]) : {},
        );
        if (isReplace) {
          eventHooks[index as number] = hook;
        } else {
          // Missing/negative/non-integer index → append. (A non-integer like
          // 1.5 would otherwise create a sparse, non-integer array property
          // that JSON.stringify silently drops, corrupting the hook list.)
          eventHooks.push(hook);
        }
        hooksRoot[event] = eventHooks;
        settings.setValue(settingScope, 'hooks', hooksRoot);
        // The saved block is raw. Restore the resolved view before adopting it.
        settings.reloadScopeFromDisk(settingScope);
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/removeHook': {
        const event = params['event'];
        if (!isHookEvent(event)) {
          throw RequestError.invalidParams(undefined, 'Invalid hook event');
        }
        const index = params['index'];
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0
        ) {
          throw RequestError.invalidParams(undefined, 'Invalid hook index');
        }
        // Workspace-global write, same contract as setHook above.
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = loadRequestSettings(settingsCwd);
        const settingScope = toSettingsScope(params['scope']);
        const hooksRoot = {
          ...toRecord(settings.forScope(settingScope).originalSettings.hooks),
        };
        const eventHooks = Array.isArray(hooksRoot[event])
          ? [...(hooksRoot[event] as unknown[])]
          : [];
        if (index >= eventHooks.length) {
          throw RequestError.invalidParams(
            undefined,
            `Hook index ${index} out of range (event has ${eventHooks.length} hooks)`,
          );
        }
        eventHooks.splice(index, 1);
        hooksRoot[event] = eventHooks;
        settings.setValue(settingScope, 'hooks', hooksRoot);
        settings.reloadScopeFromDisk(settingScope);
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/settings/setExtensionSetting': {
        const extensionId = params['extensionId'];
        const settingKey = params['settingKey'];
        const value = params['value'];
        if (typeof extensionId !== 'string' || !extensionId) {
          throw RequestError.invalidParams(
            undefined,
            'extensionId is required',
          );
        }
        if (typeof settingKey !== 'string' || !settingKey) {
          throw RequestError.invalidParams(undefined, 'settingKey is required');
        }
        if (typeof value !== 'string') {
          throw RequestError.invalidParams(undefined, 'value must be a string');
        }
        // Workspace-global write: the workspaceExtensions status route
        // reports the bootstrap workspace, same contract as setMcpServer.
        const settingsCwd = requestedCwd || this.config.getTargetDir();
        const settings = loadRequestSettings(settingsCwd);
        const extensionManager = new ExtensionManager({
          workspaceDir: settingsCwd,
          isWorkspaceTrusted: settings.isTrusted,
          locale: getCurrentLanguage(),
        });
        await extensionManager.refreshCache();
        const extension = extensionManager
          .getLoadedExtensions()
          .find((item) => item.id === extensionId || item.name === extensionId);
        if (!extension) {
          throw RequestError.invalidParams(undefined, 'Extension not found');
        }
        const extScope =
          toSettingsScope(params['scope']) === SettingScope.Workspace
            ? ExtensionSettingScope.WORKSPACE
            : ExtensionSettingScope.USER;
        if (
          extScope === ExtensionSettingScope.WORKSPACE &&
          !settings.isTrusted
        ) {
          throw RequestError.invalidParams(
            undefined,
            'Workspace is not trusted for workspace extension settings',
          );
        }
        await updateSetting(
          extension.config,
          extension.id,
          settingKey,
          async () => value,
          extScope,
          extensionManager.getExtensionSettingsPathOptions(extension),
        );
        // Unlike the sibling core-setting handlers, this persists through
        // `updateSetting` (extension settings store), not `settings.setValue`,
        // so `settings` here is just the snapshot loaded above and is reused to
        // build the response.
        this.adoptRequestSettings(settings, settingsCwd);
        return this.buildCoreSettings(settings, settingsCwd);
      }
      case 'qwen/permissions/getSettings': {
        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadPermissionSettings(settingsCwd);
        return buildPermissionSettings(settings) as unknown as Record<
          string,
          unknown
        >;
      }
      case PERMISSIONS_SET_RULES_METHOD: {
        const scope = params['scope'];
        const ruleType = params['ruleType'];
        if (scope !== 'user' && scope !== 'workspace') {
          throw RequestError.invalidParams(
            undefined,
            'scope must be "user" or "workspace"',
          );
        }
        if (ruleType !== 'allow' && ruleType !== 'ask' && ruleType !== 'deny') {
          throw RequestError.invalidParams(
            undefined,
            'ruleType must be "allow", "ask", or "deny"',
          );
        }

        const settingsCwd = this.settingsCwdFor(requestedCwd, params);
        const settings = this.loadPermissionSettings(settingsCwd);
        const settingScope =
          scope === 'workspace' ? SettingScope.Workspace : SettingScope.User;
        const scopeSettings =
          scope === 'workspace'
            ? settings.workspace.settings
            : settings.user.settings;
        // Diff the layer being edited: the merged view also contains the
        // requesting workspace's own rules, which can hide a user-scope
        // change from every other workspace's live session.
        const before = readPermissionRuleSet(scopeSettings);
        const existingRules = readPermissionRuleSet(scopeSettings)[ruleType];
        let rules: string[];
        try {
          rules = normalizePermissionRules(params['rules'], {
            existingRules,
          });
        } catch (error) {
          if (error instanceof PermissionRulesValidationError) {
            throw RequestError.invalidParams(undefined, error.message);
          }
          throw error;
        }

        settings.setValue(settingScope, `permissions.${ruleType}`, rules);
        // `setValue` already recomputed the in-memory merged view, so read the
        // "after" state from the same instance instead of reloading from disk
        // (avoids redundant I/O and a concurrency window where another handler
        // could mutate settings between the two loads).
        const after = readPermissionRuleSet(scopeSettings);
        this.syncLivePermissionManagers(
          before,
          after,
          settingScope,
          settingsCwd,
        );
        return childResult(
          PERMISSIONS_SET_RULES_METHOD,
          buildPermissionSettings(settings),
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload: {
        this.workspaceSessionCache.invalidateExtensions();
        if (
          !this.settings.reloadScopesFromDiskAtomically([
            SettingScope.User,
            SettingScope.Workspace,
          ])
        ) {
          debugLogger.warn('Model-provider settings reload failed');
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
            {
              configsRefreshed: 0,
              configsFailed: 1,
            },
          );
        }
        const reloadRevision = ++this.modelProviderReloadRevision;
        const merged = this.settings.merged;
        const reloadedLayers = baseUrlLayers.syncHost(this);
        if (params['subscriptionSignedOut'] === true) {
          let configsRefreshed = 0;
          let configsFailed = 0;
          baseUrlLayers.syncAgent(this, reloadedLayers);
          if (
            this.config.getAuthType() === AuthType.QWEN_SUBSCRIPTION ||
            merged.security?.auth?.selectedType === AuthType.QWEN_SUBSCRIPTION
          ) {
            this.config.setSubscriptionPlan(undefined);
            configsRefreshed++;
          }
          for (const config of this.initializingConfigs) {
            if (
              config !== this.config &&
              config.getAuthType() === AuthType.QWEN_SUBSCRIPTION
            ) {
              config.setSubscriptionPlan(undefined);
              configsRefreshed++;
            }
          }
          for (const session of this.sessions.values()) {
            if (
              session.getConfig().getAuthType() !== AuthType.QWEN_SUBSCRIPTION
            )
              continue;
            try {
              if (!session.isTurnIdle()) await session.cancelPendingPrompt();
              await session.reloadModelProvidersFromDisk({
                subscriptionSignedOut: true,
              });
              configsRefreshed++;
            } catch {
              configsFailed++;
            }
          }
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
            {
              configsRefreshed,
              configsFailed,
            },
          );
        }
        const subscriptionModels = merged.modelProviders?.[
          AuthType.QWEN_SUBSCRIPTION
        ]
          ?.filter(
            (model) =>
              model.subscriptionChatModel !== false &&
              !model.imageOnly &&
              !model.voiceOnly &&
              !model.fastOnly &&
              !model.visionOnly &&
              !model.realtimeOnly,
          )
          .map((model) => model.id);
        // `cwd` is request-supplied, so enforce the boundary here rather than
        // trusting every reload route to pass a daemon-own cwd.
        reloadWorkspaceEnvironment(
          this.config.getTargetDir(),
          cwd,
          merged,
          this.settings.isTrusted
            ? this.settings.workspace?.settings?.env
            : undefined,
        );
        // This replaces the process-wide env, so no previously applied
        // workspace stamp may survive it.
        this.workspaceSessionCache.invalidateOwnWorkspaceEnv();
        const providerProtocol = merged.providerProtocol ?? {};
        let configsRefreshed = 0;
        let configsFailed = 0;
        let modelCatalogWarning: string | undefined;
        let subscriptionCatalogAvailable = false;
        const subscriptionSession = new QwenSubscriptionSession();
        const refreshModels =
          params['refreshModels'] === true && subscriptionSession.isSignedIn();
        const subscriptionIdentity = subscriptionSession.getIdentity();
        const canCopyCatalog = () =>
          refreshModels &&
          reloadRevision === this.modelProviderReloadRevision &&
          subscriptionSession.getIdentity() === subscriptionIdentity;
        if (refreshModels) {
          try {
            const catalog = await this.config.refreshSubscriptionModels();
            subscriptionCatalogAvailable = true;
            if (catalog.cached)
              modelCatalogWarning = SUBSCRIPTION_MODELS_CACHED;
          } catch {
            modelCatalogWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
            debugLogger.debug(
              'Subscription catalog refresh failed during model selection',
            );
          }
          if (
            reloadRevision !== this.modelProviderReloadRevision ||
            subscriptionSession.getIdentity() !== subscriptionIdentity
          )
            return childResult(
              SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
              {
                configsRefreshed: 0,
                configsFailed: 1,
              },
            );
        }

        const updateSubscriptionCatalog = (config: Config) => {
          if (!canCopyCatalog()) return;
          if (!subscriptionCatalogAvailable)
            config.invalidateSubscriptionModels();
          else config.copySubscriptionModelsFrom(this.config);
        };

        const reloadConfig = async (config: Config, id: string) => {
          if (reloadRevision !== this.modelProviderReloadRevision) return;
          try {
            config.reloadModelProvidersConfig(
              merged.modelProviders,
              providerProtocol,
            );
            config.setBaseUrlOverrideLayers?.(reloadedLayers);
            if (config !== this.config) updateSubscriptionCatalog(config);
            config.setFastModel?.(merged.fastModel);
            config.setCompactionModel?.(merged.compactionModel);
            config.setVisionModel?.(merged.visionModel);
            await config.setImageModel(merged.imageModel);
            await config.setVideoModel?.(merged.videoModel);
            configsRefreshed += 1;
          } catch {
            configsFailed += 1;
            debugLogger.warn(`Model-provider reload failed for ${id}`);
          }
        };

        await reloadConfig(this.config, 'bootstrap');
        if (
          reloadRevision === this.modelProviderReloadRevision &&
          merged.security?.auth?.selectedType === AuthType.QWEN_SUBSCRIPTION &&
          subscriptionModels?.includes(
            merged.model?.name ?? this.config.getModel(),
          ) &&
          (!merged.security.auth.enforcedType ||
            merged.security.auth.enforcedType === AuthType.QWEN_SUBSCRIPTION)
        ) {
          try {
            this.config.syncModelSelection(
              AuthType.QWEN_SUBSCRIPTION,
              merged.model?.name ?? this.config.getModel(),
              QWEN_SUBSCRIPTION_BASE_URL,
            );
            await this.config.refreshAuth(AuthType.QWEN_SUBSCRIPTION);
          } catch {
            configsFailed += 1;
            debugLogger.warn('Subscription bootstrap activation failed');
          }
        }
        for (const config of this.initializingConfigs) {
          if (config !== this.config) {
            await reloadConfig(config, `initializing:${config.getSessionId()}`);
          }
        }
        for (const [id, session] of this.sessions) {
          try {
            await session.reloadModelProvidersFromDisk();
            session.getConfig().setBaseUrlOverrideLayers?.(reloadedLayers);
            updateSubscriptionCatalog(session.getConfig());
            configsRefreshed += 1;
          } catch {
            configsFailed += 1;
            debugLogger.warn(`Model-provider reload failed for session ${id}`);
          }
        }

        return childResult(
          SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
          {
            configsRefreshed,
            configsFailed,
            ...(modelCatalogWarning ? { modelCatalogWarning } : {}),
          },
        );
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceReload: {
        if (params['modelPreferencesOnly'] === true) {
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            this.reloadWorkspaceModelPreferences(),
          );
        }
        if (params['generatedUiOnly'] === true) {
          return childResult(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            await this.reloadGeneratedUiSetting(),
          );
        }
        const oldMerged = structuredClone(this.settings.merged);

        this.settings.reloadScopeFromDisk(SettingScope.User);
        this.settings.reloadScopeFromDisk(SettingScope.Workspace);
        const newMerged = this.settings.merged;

        const envResult = reloadWorkspaceEnvironment(
          this.config.getTargetDir(),
          cwd,
          newMerged,
          this.settings.isTrusted
            ? this.settings.workspace?.settings?.env
            : undefined,
        );

        const changed = diffSettingsKeys(oldMerged, newMerged);
        const authBaseUrlChanged =
          oldMerged.security?.auth?.baseUrl !==
          newMerged.security?.auth?.baseUrl;
        if (
          !isDeepStrictEqual(
            oldMerged.model?.preferences,
            newMerged.model?.preferences,
          )
        ) {
          this.reloadWorkspaceModelPreferences();
          const { preferences: _old, ...oldModel } = oldMerged.model ?? {};
          const { preferences: _new, ...newModel } = newMerged.model ?? {};
          if (isDeepStrictEqual(oldModel, newModel)) changed.delete('model');
        }
        const envChanged =
          envResult.updatedKeys.length > 0 || envResult.removedKeys.length > 0;
        this.workspaceSessionCache.invalidateAll();
        const providersChanged =
          changed.has('modelProviders') || changed.has('providerProtocol');
        if (providersChanged) {
          this.modelProviderReloadRevision += 1;
        }

        // A settings-file edit to the Session Workflow gate must reach live
        // sessions too. The UI ext method pins every Session's provider to the
        // daemon-held override, so without re-deriving it here a disk change
        // (hand edit, dotfile sync) would stay masked until daemon restart.
        const readSessionWorkflow = (merged: Record<string, unknown>) =>
          (merged as { experimental?: { sessionWorkflow?: unknown } })
            .experimental?.sessionWorkflow === true;
        const reloadedSessionWorkflow = readSessionWorkflow(newMerged);
        const reloadedLayers = baseUrlLayers.syncHost(this);
        // Apply the reloaded gate to live sessions unconditionally. A
        // merged↔merged diff against `oldMerged` is unreliable here:
        // `this.settings` is a replaceable "latest loaded" cache that many
        // handlers swap for a fresh loadSettings instance, and after such a
        // swap the diff compares two fresh views of the same disk state and
        // misses a flip the live sessions (which still hold their own,
        // now-stale LoadedSettings) never saw. The helper makes the no-op
        // decision per live session — comparing the reloaded disk value
        // against each session's effective gate — so calling it on every
        // reload is idempotent, re-pins only the sessions that actually
        // change, and keeps the daemon-held override equal to the disk
        // truth (which also covers a disk state that contradicts a
        // UI-pinned override).
        this.applySessionWorkflowOverrideToLiveSessions(
          reloadedSessionWorkflow,
        );

        // Fold a missing key to the fresh-session default (AUTO for
        // unrestricted sessions; restricted sessions converge on DEFAULT per
        // session below) so a key deletion reaches live sessions too. A
        // present-but-invalid value folds to undefined instead: boot rejects
        // that file, so reload must not converge live sessions on it either
        // (folding it to AUTO would silently escalate the approval gate),
        // and the undefined is never recorded as converged.
        const reloadedApprovalMode = foldReloadApprovalMode(
          newMerged.tools?.approvalMode,
        );
        if (reloadedApprovalMode === undefined) {
          debugLogger.warn(
            'reload: tools.approvalMode holds a value boot would reject; live sessions keep their current modes until the file is corrected',
          );
        }

        const sessions = [...this.sessions.entries()];
        const refreshed: string[] = [];
        const skipped: string[] = [];
        const hookFailures = await this.applyHooksReloadToKnownConfigs();

        const results = await Promise.allSettled(
          sessions.map(async ([id, session]) => {
            const config = session.getConfig();
            config.setBaseUrlOverrideLayers?.(reloadedLayers);
            if (hookFailures.has(config)) {
              skipped.push(id);
              return;
            }
            // Workflow admission and controls follow the live flag even
            // while a turn or a detached workflow is running.
            const workflowsWereEnabled = config.isWorkflowsEnabled();
            config.applyWorkflowsEnabledSetting(
              newMerged.tools?.workflowsEnabled,
            );
            if (config.isWorkflowsEnabled() !== workflowsWereEnabled) {
              if (!config.isWorkflowsEnabled()) {
                // With the controls off, the tasks view hides a background
                // run and cancel answers `disabled`; one admitted before
                // the reload would keep running unseen, so end it here.
                const cancelled = config
                  .getWorkflowRunRegistry()
                  .cancelBackgroundRuns(Date.now());
                if (cancelled.length > 0) {
                  debugLogger.info(
                    `reload: workflows turned off; cancelled background workflow runs ${cancelled.join(', ')} in session ${id}`,
                  );
                }
              }
              try {
                await session.sendAvailableCommandsUpdate();
              } catch (err) {
                debugLogger.warn(
                  `reload: sendAvailableCommandsUpdate failed for session ${id}: ${err}`,
                );
              }
            }

            const reasoningError = config.stageReasoningOverrides?.(
              newMerged.modelProviders,
              newMerged.providerProtocol ?? {},
            );
            if (reasoningError)
              await session
                .sendUpdate({
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: reasoningError },
                  _meta: { [META_KEYS.discreteMessage]: true },
                })
                .catch((error) =>
                  debugLogger.warn('Reasoning notice delivery failed', error),
                );
            if (!session.isIdle()) {
              skipped.push(id);
              return;
            }
            const authType = config.getAuthType();
            const previousRoute = getSessionModelRouteIdentity(config);

            const sessionProvidersChanged =
              JSON.stringify(config.getModelProvidersConfig()) !==
                JSON.stringify(newMerged.modelProviders) ||
              JSON.stringify(config.getProviderProtocolConfig()) !==
                JSON.stringify(newMerged.providerProtocol ?? {});

            // Long-lived ACP sessions never restart, so honor providerProtocol
            // changes here too (its requiresRestart only gates the TUI path) and
            // always pass the current map so a modelProviders-only reload doesn't
            // re-register against a stale protocol mapping.
            if (sessionProvidersChanged) {
              try {
                config.reloadModelProvidersConfig(
                  newMerged.modelProviders,
                  newMerged.providerProtocol ?? {},
                );
              } catch (err) {
                debugLogger.warn(
                  `reload: reloadModelProvidersConfig failed for session ${id}: ${err}`,
                );
              }
            }

            try {
              await config.setImageModel(newMerged.imageModel);
              await config.setVideoModel?.(newMerged.videoModel);
            } catch (err) {
              debugLogger.warn(
                `reload: generation model selection failed for session ${id}: ${err}`,
              );
            }
            config.setFastModel?.(newMerged.fastModel);
            config.setCompactionModel?.(newMerged.compactionModel);
            config.setVisionModel?.(newMerged.visionModel);

            const reloadSwitch = resolveHotReloadModelSwitch(
              changed,
              newMerged,
              config,
            );
            if (reloadSwitch) {
              try {
                await applyHotReloadModelSwitch(config, reloadSwitch);
                await session.reloadReasoningForModelChange(previousRoute);
                session.notifyModelUpdated?.();
              } catch (err) {
                debugLogger.warn(
                  `reload: switchModel failed for session ${id}: ${err}`,
                );
              }
            } else if (
              (sessionProvidersChanged || envChanged || authBaseUrlChanged) &&
              authType
            ) {
              try {
                await this.refreshAuthWithPersistedReasoning(
                  config,
                  this.settings,
                  authType,
                );
                await session.reloadReasoningForModelChange(previousRoute);
              } catch (err) {
                debugLogger.warn(
                  `reload: refreshAuth failed for session ${id}: ${err}`,
                );
              }
            } else if (changed.has('model')) {
              session.reloadReasoningSelection();
            }

            if (changed.has('tools')) {
              const disabled = normalizeDisabledToolList(
                newMerged.tools?.disabled,
              );
              config.setDisabledTools(new Set(disabled));
            }

            config.setWorkflowKeywordTriggerEnabled(
              newMerged.ui?.disableWorkflowKeywordTrigger !== true,
            );

            // Apply the reloaded approval mode only when it differs from
            // what this session last converged on (see the record's
            // derivation above); the `!== previousMode` guard keeps the
            // apply idempotent for sessions already at the disk value while
            // the record still advances, so a later round-trip of the file
            // re-converges exactly the sessions that moved. An undefined
            // fold (present-but-invalid file value) is neither applied nor
            // recorded, so no session converges on a value boot would
            // reject. Restricted sessions ignore the file at boot
            // (loadCliConfig pins them to DEFAULT), so reload must converge
            // them on DEFAULT too — pushing the file value (or the AUTO fold
            // of a missing key) into a safe-mode session would silently
            // strip its approval restriction.
            // Session-agent sessions are pinned to DEFAULT too: every write
            // they make asks in the chat session (Config refuses other modes).
            const reloadedSessionMode =
              isRestrictedApprovalModeConfig(config) ||
              config.isSessionAgentSession?.() === true
                ? ApprovalMode.DEFAULT
                : reloadedApprovalMode;
            const previousMode = config.getApprovalMode();
            const convergedMode = this.sessionApprovalModeConverged.get(id);
            if (
              reloadedSessionMode !== undefined &&
              reloadedSessionMode !== convergedMode
            ) {
              if (reloadedSessionMode !== previousMode) {
                try {
                  config.setApprovalMode(reloadedSessionMode);
                  if (
                    reloadedSessionMode === 'plan' ||
                    previousMode === 'plan'
                  ) {
                    session.clearActiveTodoPlanRevision();
                  }
                  this.sessionApprovalModeConverged.set(
                    id,
                    reloadedSessionMode,
                  );
                } catch (err) {
                  debugLogger.warn(
                    `reload: setApprovalMode failed for session ${id}: ${err}`,
                  );
                }
              } else {
                this.sessionApprovalModeConverged.set(id, reloadedSessionMode);
              }
            }

            try {
              await config.refreshHierarchicalMemory();
            } catch (err) {
              debugLogger.warn(
                `reload: refreshHierarchicalMemory failed for session ${id}: ${err}`,
              );
            }
            try {
              await config.getLlmClient()?.refreshSystemInstruction();
            } catch (err) {
              debugLogger.warn(
                `reload: refreshSystemInstruction failed for session ${id}: ${err}`,
              );
            }

            refreshed.push(id);
          }),
        );
        for (let i = 0; i < results.length; i++) {
          if (results[i]!.status === 'rejected') {
            const reason = (results[i] as PromiseRejectedResult).reason;
            debugLogger.warn(
              `Session ${sessions[i]![0]} reload failed: ${reason}`,
            );
            skipped.push(sessions[i]![0]);
          }
        }

        await this.reloadGeneratedUiSetting();

        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
          env: envResult,
          changedKeys: [...changed],
          sessionsRefreshed: refreshed,
          sessionsSkipped: skipped,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh: {
        const rawReason = params['reason'];
        const rawSessionIds = params['sessionIds'];
        const includeUserSettings = params['includeUserSettings'];
        if (
          includeUserSettings !== undefined &&
          typeof includeUserSettings !== 'boolean'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'includeUserSettings must be a boolean',
          );
        }
        if (includeUserSettings && rawReason === 'content') {
          throw RequestError.invalidParams(
            undefined,
            'includeUserSettings requires a settings refresh',
          );
        }
        if (
          rawSessionIds !== undefined &&
          (!Array.isArray(rawSessionIds) ||
            !rawSessionIds.every(
              (id) => typeof id === 'string' && id.trim().length > 0,
            ))
        ) {
          throw RequestError.invalidParams(
            undefined,
            'sessionIds must be an array of non-empty strings',
          );
        }
        if (
          rawReason !== undefined &&
          rawReason !== 'settings' &&
          rawReason !== 'content' &&
          rawReason !== 'all'
        ) {
          throw RequestError.invalidParams(
            undefined,
            'reason must be settings, content, or all',
          );
        }
        const reason = rawReason ?? 'all';
        const selectedSessions =
          rawSessionIds === undefined
            ? undefined
            : [
                ...new Set(
                  (rawSessionIds as string[]).map(normalizeSessionIdForLookup),
                ),
              ].map((id) => this.sessionOrThrow(id));
        if (selectedSessions?.length === 0) {
          return childResult(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {
            sessionsRefreshed: 0,
            sessionsFailed: 0,
            configsRefreshed: 0,
            configsFailed: 0,
            reason,
          });
        }
        const refreshSettings = reason !== 'content';
        const refreshContent = reason !== 'settings';
        if (refreshSettings) {
          const reloaded = includeUserSettings
            ? this.workspaceSettings.reloadScopesFromDiskAtomically([
                SettingScope.Workspace,
                SettingScope.User,
              ])
            : this.workspaceSettings.reloadScopeFromDisk(
                SettingScope.Workspace,
              );
          if (!reloaded) {
            throw new Error('Failed to reload workspace skill settings');
          }
        }
        const sessions = selectedSessions ?? this.getActiveSessions();
        const settingsReloadResults = refreshSettings
          ? await Promise.allSettled(
              sessions.map((session) =>
                Promise.resolve().then(() =>
                  includeUserSettings
                    ? session.reloadSkillSettings(true)
                    : session.reloadSkillSettings(),
                ),
              ),
            )
          : undefined;
        let configResults: Array<PromiseSettledResult<void>> = [];
        if (refreshContent) {
          await this.ensureBootstrapSkillManager(this.config);
          const skillManagers = new Set(
            [this.config, ...sessions.map((session) => session.getConfig())]
              .map((config) => config.getSkillManager())
              .filter(
                (manager): manager is NonNullable<typeof manager> =>
                  manager !== undefined,
              ),
          );
          configResults = await Promise.allSettled(
            [...skillManagers].map((manager) => manager.refreshCache()),
          );
          for (const result of configResults) {
            if (result.status === 'rejected') {
              debugLogger.warn(`Skill config refresh failed: ${result.reason}`);
            }
          }
        }
        const results = await Promise.allSettled(
          sessions.map((session, index) => {
            const settingsReload = settingsReloadResults?.[index];
            if (settingsReload?.status === 'rejected') {
              return Promise.reject(settingsReload.reason);
            }
            return session.refreshSkillsFromSettings({
              reloadSettings: false,
              notifyConfigChanged: !refreshContent,
            });
          }),
        );
        for (let i = 0; i < results.length; i++) {
          if (results[i]!.status === 'rejected') {
            const reason = (results[i] as PromiseRejectedResult).reason;
            debugLogger.warn(
              `Session ${sessions[i]!.getId()} skill refresh failed: ${reason}`,
            );
          }
        }
        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {
          sessionsRefreshed: results.filter(
            (result) => result.status === 'fulfilled',
          ).length,
          sessionsFailed: results.filter(
            (result) => result.status === 'rejected',
          ).length,
          configsRefreshed: configResults.filter(
            (result) => result.status === 'fulfilled',
          ).length,
          configsFailed: configResults.filter(
            (result) => result.status === 'rejected',
          ).length,
          reason,
        });
      }
      case SERVE_CONTROL_EXT_METHODS.workspaceDirectories: {
        const action = params['action'];
        const rawPath = params['path'];
        if (action !== 'add' && action !== 'remove') {
          throw RequestError.invalidParams(
            undefined,
            "action must be 'add' or 'remove'",
          );
        }
        if (
          typeof rawPath !== 'string' ||
          rawPath.length === 0 ||
          rawPath.includes('\0')
        ) {
          throw RequestError.invalidParams(undefined, 'path is required');
        }
        if (action === 'add' && !path.isAbsolute(rawPath)) {
          throw RequestError.invalidParams(
            undefined,
            'path must be an absolute directory path',
          );
        }
        if (this.config.isRestrictiveSandbox()) {
          throw new RequestError(-32003, 'Restrictive sandbox mode active', {
            errorKind: 'restrictive_sandbox',
          });
        }
        if (
          isReservedStandaloneSessionSourceType(
            this.config.getSessionSourceType(),
          ) ||
          this.config.getSessionExecutionEngine?.() === 'managed'
        ) {
          throw new RequestError(
            -32004,
            'This workspace cannot manage extra directories',
            { errorKind: 'directory_management_unsupported' },
          );
        }
        // `workspaceSettingsActive` is false for two unrelated states: an
        // untrusted workspace, and a trusted workspace rooted at `$HOME`
        // (whose `~/.qwen/settings.json` must not be read twice). Only the
        // first is a trust failure; telling a home-rooted workspace it is
        // untrusted points at a grant that cannot fix it.
        if (!this.config.isTrustedFolder()) {
          throw new RequestError(-32005, 'Workspace is not trusted.', {
            errorKind: 'untrusted_workspace',
          });
        }
        if (!this.workspaceSettings.workspaceSettingsActive) {
          throw new RequestError(
            -32004,
            'A workspace rooted at the home directory cannot manage extra directories',
            { errorKind: 'directory_management_unsupported' },
          );
        }

        // Resolve an entry the same way runtime configuration does: expand
        // `~`, resolve relative entries against the workspace root, then
        // canonicalize. A missing path keeps its resolved absolute form so a
        // stale entry can still be matched and removed.
        const resolveDirectoryEntry = async (
          entry: string,
        ): Promise<string> => {
          const expanded = expandHomeDir(entry);
          const absolute = path.isAbsolute(expanded)
            ? expanded
            : path.resolve(this.config.getTargetDir(), expanded);
          try {
            return await fs.realpath(absolute);
          } catch {
            return absolute;
          }
        };

        let canonicalPath: string;
        if (action === 'add') {
          canonicalPath = await resolveAddedDirectoryTarget(
            rawPath,
            this.config.getTargetDir(),
            this.config.getFolderTrust?.() === true,
          );
        } else {
          // Removal must still work for relative or `~` entries and after the
          // directory disappears from disk; otherwise a supported entry could
          // never leave the workspace list.
          canonicalPath = await resolveDirectoryEntry(rawPath);
        }

        const configs: Config[] = [this.config];
        for (const session of this.getActiveSessions()) {
          const sessionConfig = session.getConfig();
          if (!configs.includes(sessionConfig)) {
            configs.push(sessionConfig);
          }
        }

        const canonicalPrimary = await resolveDirectoryEntry(
          this.config.getTargetDir(),
        );
        if (action === 'remove' && canonicalPath === canonicalPrimary) {
          throw new RequestError(
            -32602,
            'The primary workspace directory cannot be removed',
            { errorKind: 'initial_directory' },
          );
        }
        if (action === 'add' && canonicalPath === canonicalPrimary) {
          throw new RequestError(
            -32602,
            'The primary workspace directory is already part of the workspace',
            { errorKind: 'primary_directory' },
          );
        }

        // The child's LoadedSettings snapshot can lag a write made by another
        // owner (for example a session's `/directory add`). Re-read the
        // workspace layer before deriving the next list so an add or remove
        // does not overwrite or miss entries already saved on disk.
        if (
          !this.workspaceSettings.reloadScopeFromDisk(SettingScope.Workspace)
        ) {
          throw new RequestError(
            -32603,
            'Failed to reload workspace settings',
            { errorKind: 'settings_reload_failed' },
          );
        }
        const workspaceFile = this.workspaceSettings.workspace;
        const configured =
          workspaceFile.originalSettings.context?.includeDirectories;
        const existing = Array.isArray(configured)
          ? configured.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        // `workspaceFile.settings` is the MERGED layer, and
        // `context.includeDirectories` merges with `MergeStrategy.CONCAT`, so
        // a user-scope value would land ahead of the workspace entries. Pairing
        // the two arrays by index would therefore resolve a workspace entry
        // with an unrelated user entry. Position them instead by removing this
        // layer's own leading entries and taking the next `existing.length`.
        const resolvedConfigured =
          workspaceFile.settings.context?.includeDirectories;
        const mergedResolved = Array.isArray(resolvedConfigured)
          ? resolvedConfigured.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        // `existing` (unresolved, workspace scope) sits at the END of the
        // merged array, after every other scope's entries. Locate that tail by
        // its unresolved spelling: an entry resolved from another scope cannot
        // equal a workspace spelling unless it is that same entry.
        const resolvedForExisting =
          mergedResolved.length === existing.length
            ? mergedResolved
            : mergedResolved.slice(mergedResolved.length - existing.length);
        // Existing entries may be relative, use `~`, contain environment
        // variables, be non-canonical, or already be deleted. Resolve the
        // runtime value for matching and display while persisting the original
        // spelling.
        const entries = await Promise.all(
          existing.map(async (entry, index) => {
            const resolved = resolvedForExisting[index] ?? entry;
            return {
              entry,
              resolved,
              canonical: await resolveDirectoryEntry(resolved),
            };
          }),
        );
        const normalizedRawPath = path.resolve(rawPath);
        const nextEntries =
          action === 'add'
            ? entries.some(({ canonical }) => canonical === canonicalPath)
              ? entries
              : [
                  ...entries,
                  {
                    entry: canonicalPath,
                    resolved: canonicalPath,
                    canonical: canonicalPath,
                  },
                ]
            : entries.filter(
                ({ entry, canonical }) =>
                  canonical !== canonicalPath &&
                  entry !== rawPath &&
                  entry !== normalizedRawPath,
              );
        const next = nextEntries.map(({ entry }) => entry);
        const listChanged =
          next.length !== existing.length ||
          next.some((entry, index) => entry !== existing[index]);

        if (listChanged) {
          this.workspaceSettings.setValue(
            SettingScope.Workspace,
            'context.includeDirectories',
            next,
            undefined,
            { throwOnWriteFailure: true },
          );
        }

        const warnings: string[] = [];
        for (const config of configs) {
          const workspaceContext = config.getWorkspaceContext();
          if (action === 'add') {
            const before = workspaceContext.getDirectories().length;
            workspaceContext.addDirectory(canonicalPath);
            if (workspaceContext.getDirectories().length === before) continue;
          } else if (workspaceContext.isInitialDirectory(canonicalPath)) {
            // A session that /cd'd into this directory uses it as its working
            // directory. The workspace list still drops it; this session keeps
            // it as its root, so report that instead of failing the whole
            // workspace-level removal.
            warnings.push(
              `A session keeps ${canonicalPath} as its working directory`,
            );
            continue;
          } else if (!workspaceContext.removeDirectory(canonicalPath)) {
            continue;
          }
          warnings.push(...(await refreshWorkspaceRuntimeContext(config)));
        }

        return childResult(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          primaryDirectory: this.config.getTargetDir(),
          directories: await Promise.all(
            nextEntries.map(({ resolved }) => resolveDirectoryEntry(resolved)),
          ),
          changed: listChanged,
          warnings,
        });
      }
      default:
        throw RequestError.methodNotFound(method);
    }
  }

  // --- private helpers ---

  /**
   * Reverse tool channel (issue #5626, Phase 2). Build the session
   * `McpClientManager`'s `sendSdkMcpMessage` callback. Client-hosted
   * (extension) MCP servers are registered SDK-type, so the manager routes
   * their JSON-RPC through this callback. We forward each frame UP to the
   * parent serve process via the `qwen/control/client_mcp/message` ext-method;
   * the parent's `BridgeClient.extMethod` hands it to the per-WS-connection
   * `ClientMcpRegistrar`, which carries it down the daemon WS to the extension
   * and returns the correlated response (the `payload` field). All SDK-type
   * servers in this session share one callback — the `serverName` argument
   * routes to the right client-hosted server in the parent.
   */
  private buildClientMcpSender(sessionId?: string): SendSdkMcpMessage {
    return (serverName: string, message: JSONRPCMessage) =>
      deliverClientMcpMessage(this.connection, serverName, message, sessionId);
  }

  private disposeTranscriptReplayConfig(config: Config): void {
    this.initializingHookConfigs.delete(config);
    try {
      void Promise.resolve(config.getToolRegistry()?.stop()).catch((err) => {
        debugLogger.debug(
          `Transcript replay config tool registry stop failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    } catch (err) {
      debugLogger.debug(
        `Transcript replay config tool registry stop failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private disposeTranscriptReplayConfigs(): void {
    for (const entry of this.transcriptReplayConfigCache.values()) {
      if (entry.config) {
        this.disposeTranscriptReplayConfig(entry.config);
      }
    }
    this.transcriptReplayConfigCache.clear();
  }

  private async getTranscriptReplayConfig(
    cwd: string,
    settings: LoadedSettings,
  ): Promise<Config> {
    const key = path.resolve(cwd);
    const cached = this.transcriptReplayConfigCache.get(key);
    if (cached?.settings === settings) {
      if (cached.config) {
        return cached.config;
      }
      if (cached.pending) {
        return cached.pending;
      }
    } else if (cached?.config) {
      this.disposeTranscriptReplayConfig(cached.config);
    }

    const entry: TranscriptReplayConfigCacheEntry = { settings };
    const pending = this.newSessionConfig(
      cwd,
      [],
      settings,
      undefined,
      undefined,
      false,
      {
        skipMcpDiscovery: true,
        skipHooks: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        // Read-only replay: tolerate tools that cannot construct without the
        // subsystems skipped above (e.g. SkillTool needs the SkillManager). The
        // registry is only consulted for optional tool_call metadata during
        // replay, and ToolCallEmitter falls back to the recorded tool name.
        lenientToolWarmup: true,
      },
      false,
    );
    entry.pending = pending;
    this.transcriptReplayConfigCache.set(key, entry);
    try {
      const config = await pending;
      const current = this.transcriptReplayConfigCache.get(key);
      if (current !== entry) {
        this.disposeTranscriptReplayConfig(config);
        if (current?.config) {
          return current.config;
        }
        if (current?.pending) {
          return current.pending;
        }
        throw new Error(
          'Transcript replay config was invalidated while loading',
        );
      }
      entry.config = config;
      entry.pending = undefined;
      return config;
    } catch (error) {
      if (this.transcriptReplayConfigCache.get(key) === entry) {
        this.transcriptReplayConfigCache.delete(key);
      }
      throw error;
    }
  }

  private async newSessionConfig(
    cwd: string,
    mcpServers: McpServer[],
    settings: LoadedSettings,
    sessionSource?: SessionSource,
    sessionId?: string,
    resume?: boolean,
    initializeOptions: ConfigInitializeOptions = {},
    chatRecording?: boolean,
    restoreOptions?: SelectiveSessionRestoreOptions,
    executionEngine?: SessionExecutionEngine,
    startupSubscriptionModel?: string,
    initialWorkingDir?: string,
    automaticMemory?: SessionAutomaticMemoryPolicy,
    settingsSnapshot?: SessionSettingsSnapshotState,
  ): Promise<Config> {
    // Transcript replay is the only recording-disabled Config and must remain
    // id-less; it borrows the validated target session context from extMethod.
    const preserveIdlessSession =
      sessionId === undefined && chatRecording === false;
    const inheritedSessionId = preserveIdlessSession
      ? sessionIdContext.getStore()
      : undefined;
    // A generated id exists only to bind the debug-log context before Config
    // construction; loadCliConfig must not treat it as caller-supplied (the
    // occupancy check is for caller-chosen ids that may have a case-twin).
    const sessionIdGenerated =
      sessionId === undefined && !preserveIdlessSession;
    const effectiveSessionId =
      sessionId ?? (sessionIdGenerated ? randomUUID() : undefined);
    const debugSessionId =
      effectiveSessionId ?? inheritedSessionId ?? 'transcript-replay';
    try {
      this.assertManagedSessionAdmission(executionEngine);
      return await sessionIdContext.run(debugSessionId, () =>
        this.runWithPinnedRuntimeBaseDir(settings, cwd, async () => {
          await this.retryPendingConfigCleanup(
            Storage.getRuntimeBaseDir(),
            effectiveSessionId,
          );
          return this.newSessionConfigInRuntimeContext(
            cwd,
            mcpServers,
            settings,
            sessionSource,
            effectiveSessionId,
            resume,
            initializeOptions,
            chatRecording,
            restoreOptions,
            sessionIdGenerated,
            executionEngine,
            startupSubscriptionModel,
            initialWorkingDir,
            automaticMemory,
            settingsSnapshot,
          );
        }),
      );
    } catch (error) {
      if (error instanceof SessionIdConflictError) {
        throw new RequestError(ACP_ERROR_CODES.INVALID_PARAMS, error.message, {
          errorKind: 'session_id_conflict',
          sessionId: error.sessionId,
        });
      }
      const writerError = getSessionWriterError(error);
      if (writerError) {
        throw new RequestError(writerError.rpcCode, writerError.message, {
          errorKind: writerError.errorKind,
        });
      }
      if (sessionId && restoreOptions) {
        throw mapSessionRestoreRequestError(error, sessionId);
      }
      // A session the host's engine cannot record or own, such as a Managed
      // one without chat recording, is refused rather than degraded.
      if (error instanceof SessionExecutionEngineError) {
        throw mapSessionExecutionEngineRequestError(error, sessionId);
      }
      sandboxGuards.mapSandboxConfigRequestError(error);
      throw error;
    }
  }

  private async newSessionConfigInRuntimeContext(
    cwd: string,
    mcpServers: McpServer[],
    settings: LoadedSettings,
    sessionSource?: SessionSource,
    sessionId?: string,
    resume?: boolean,
    initializeOptions: ConfigInitializeOptions = {},
    chatRecording?: boolean,
    restoreOptions?: SelectiveSessionRestoreOptions,
    sessionIdGenerated?: boolean,
    executionEngine?: SessionExecutionEngine,
    startupSubscriptionModel?: string,
    initialWorkingDir?: string,
    automaticMemory?: SessionAutomaticMemoryPolicy,
    settingsSnapshot?: SessionSettingsSnapshotState,
  ): Promise<Config> {
    const provisionalWorkspace = isReservedStandaloneSessionSourceType(
      sessionSource?.sourceType,
    );
    const agentHostReadOnly =
      sessionSource?.sourceType === AGENT_HOST_SESSION_SOURCE_TYPE;
    const useModelPreferences =
      this.isTrustedManagedParent() &&
      !this.conversationsRuntimeProvenance &&
      settings.isTrusted &&
      !provisionalWorkspace &&
      !agentHostReadOnly &&
      executionEngine !== 'managed' &&
      this.hostExecutionEngine !== 'managed';
    // ACP/IDE-injected servers are session-level: they must outrank a project
    // `.mcp.json` and stay un-gated. Collect them separately and pass them as
    // `sessionMcpServers` (top precedence tier) rather than merging into
    // `settings.mcpServers`, where `assembleMcpServers` would demote them below
    // `.mcp.json` (#4615).
    const sessionMcpServers: Record<string, MCPServerConfig> = {};

    for (const server of agentHostReadOnly ? [] : mcpServers) {
      const stdioServer = toStdioServer(server);
      if (stdioServer) {
        const env: Record<string, string> = {};
        for (const { name: envName, value } of stdioServer.env) {
          env[envName] = value;
        }
        sessionMcpServers[stdioServer.name] = new MCPServerConfig(
          stdioServer.command,
          stdioServer.args,
          env,
        );
        continue;
      }

      const sseServer = toSseServer(server);
      if (sseServer) {
        const headers: Record<string, string> = {};
        for (const { name: headerName, value } of sseServer.headers) {
          headers[headerName] = value;
        }
        sessionMcpServers[sseServer.name] = new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          sseServer.url,
          undefined,
          Object.keys(headers).length > 0 ? headers : undefined,
        );
        continue;
      }

      const httpServer = toHttpServer(server);
      if (httpServer) {
        const headers: Record<string, string> = {};
        for (const { name: headerName, value } of httpServer.headers) {
          headers[headerName] = value;
        }
        sessionMcpServers[httpServer.name] = new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          httpServer.url,
          Object.keys(headers).length > 0 ? headers : undefined,
        );
        continue;
      }
    }

    const mergedSettings = {
      ...sandboxGuards.prepareSandboxedSessionSettings(
        this.config,
        settings.merged,
        {
          mcpServerCount: mcpServers.length,
          provisionalWorkspace,
          agentHostReadOnly,
          executionEngine,
          initialWorkingDir,
        },
      ),
      experimental: {
        ...settings.merged.experimental,
        // Older default recorders could leave a sealed deletion lease. Restore
        // under the normal certified writer before loading a writable projection.
        sessionWriterLease:
          this.sessionWriterLeaseEnabledAtStartup ||
          (resume === true &&
            sessionId !== undefined &&
            chatRecording !== false &&
            !agentHostReadOnly &&
            this.isTrustedManagedParent() &&
            (await hasSessionWriterFence(
              Storage.getRuntimeBaseDir(),
              sessionId,
            ))),
        ...(sessionSource?.sourceType === 'channel' || agentHostReadOnly
          ? { cron: false }
          : {}),
      },
    };
    const mcpAppHostSupported =
      this.clientCapabilities?._meta?.[META_KEYS.mcpAppHost] === true;
    const readGeneratedUiStartupSetting =
      mcpAppHostSupported &&
      this.isTrustedManagedParent() &&
      chatRecording !== false &&
      sessionSource?.sourceType !== 'channel'
        ? (workspaceTrusted: boolean) =>
            readGeneratedUiStartupSettingWithCache({
              cwd,
              workspaceTrusted,
              settings,
              mergedGeneratedUi: mergedSettings.experimental.generatedUi,
              settingsSnapshot,
              currentGeneratedUiReloadRevision: this.generatedUiReloadRevision,
              workspaceSessionCache: this.workspaceSessionCache,
              readFromDisk: (targetCwd, trusted) =>
                this.readGeneratedUiSettingValue(targetCwd, trusted),
            })
        : undefined;

    const sessionArg =
      resume === true
        ? { resume: sessionId, sessionId: undefined }
        : {
            sessionId,
            sessionIdGenerated: sessionIdGenerated === true || undefined,
            resume: undefined,
          };
    const argvForSession = {
      ...this.argv,
      ...(startupSubscriptionModel
        ? {
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: startupSubscriptionModel,
          }
        : {}),
      ...(provisionalWorkspace || agentHostReadOnly
        ? { experimentalLsp: false }
        : {}),
      ...(agentHostReadOnly ? { mcpConfig: undefined } : {}),
      // Docker sandbox relaunch injects a fixed --sandbox-session-id into
      // the ACP process argv. Without clearing it, every newSession()
      // inherits the same ID and the second session collides with the
      // first's writer lease (#7435).
      sandboxSessionId: undefined,
      ...sessionArg,
      continue: false,
      ...(chatRecording !== undefined ? { chatRecording } : {}),
    };

    const workflowAncestorTrustSession: {
      config: Config | undefined;
      sessionId: string | undefined;
    } = {
      config: undefined,
      sessionId: undefined,
    };
    const workflowAncestorTrustProvider =
      this.expectedPrivateParentCapability === undefined
        ? createLocalWorkflowAncestorTrustProvider(
            getOperatorTrustSettings(settings),
          )
        : this.hostExecutionEngine === 'legacy' && executionEngine !== 'managed'
          ? createParentWorkflowAncestorTrustProvider(this.connection, {
              isParentTrusted: () =>
                this.isTrustedManagedParent() &&
                this.workflowAncestorTrustConnected &&
                !this.managedShuttingDown,
              getSessionId: () => workflowAncestorTrustSession.sessionId,
              getCwdState: () => {
                const config = workflowAncestorTrustSession.config;
                if (!config) return undefined;
                try {
                  return {
                    canonicalTargetDir: realpathSync.native(
                      config.getTargetDir(),
                    ),
                    epoch: this.workflowAncestorTrustCwdEpochs.get(config) ?? 0,
                  };
                } catch {
                  return undefined;
                }
              },
            })
          : undefined;
    const config = await loadCliConfig(
      mergedSettings,
      argvForSession,
      cwd,
      // Ordinary ACP sessions preserve normal extension behavior. Agent Host
      // sessions pass [] because their workspace is a read-only capability.
      agentHostReadOnly ? [] : undefined,
      // Pass separated hooks for proper source attribution
      agentHostReadOnly ? {} : getSeparatedHookSettings(settings),
      // CRITICAL: close over the per-request `settings` (LoadedSettings
      // instance), NOT over the `mergedSettings` snapshot built above.
      // `LoadedSettings.setValue` replaces `_merged`, so a closure over the
      // snapshot would never see workspace toggles applied during the
      // session. ACP/Zed sessions otherwise leak persisted disabled skills
      // into the first <available_skills> at cold start.
      agentHostReadOnly ? undefined : buildDisabledSkillNamesProvider(settings),
      agentHostReadOnly ? undefined : sessionMcpServers,
      // The daemon owns the settings watcher lifecycle.
      undefined,
      // A duplicate caller-supplied session id must fail this one request,
      // not process.exit(1) the shared ACP child and every session on its
      // channel. newSessionConfig maps the throw to a RequestError.
      true,
      this.managedToolInvocationGuard ||
        restoreOptions ||
        provisionalWorkspace ||
        initialWorkingDir ||
        agentHostReadOnly ||
        executionEngine ||
        automaticMemory ||
        workflowAncestorTrustProvider ||
        useModelPreferences ||
        readGeneratedUiStartupSetting
        ? {
            ...(readGeneratedUiStartupSetting
              ? { readGeneratedUiStartupSetting }
              : {}),
            ...(useModelPreferences
              ? {
                  workspaceModelPreferences: true,
                  modelPreferences: copyModelPreferences(
                    settings.merged.model?.preferences,
                  ),
                }
              : {}),
            ...(workflowAncestorTrustProvider
              ? { workflowAncestorTrustProvider }
              : {}),
            ...(provisionalWorkspace
              ? { provisionalWorkspace: true as const }
              : {}),
            ...(initialWorkingDir ? { initialWorkingDir } : {}),
            ...(executionEngine ? { executionEngine } : {}),
            ...(automaticMemory !== undefined ? { automaticMemory } : {}),
            ...(agentHostReadOnly ? { agentHostReadOnly: true as const } : {}),
            // Only the Managed host accepts `managed`: its tools run in the
            // session's Runtime worker.
            ...(executionEngine === 'managed' && this.managedRuntimeEnvironment
              ? {
                  managedRuntimeEnvironment: this.managedRuntimeEnvironment,
                  onManagedEngineQuarantine: (
                    quarantined: boolean,
                    reason: Error,
                  ) => this.setManagedEngineQuarantine(quarantined, reason),
                }
              : {}),
            ...(this.managedToolInvocationGuard
              ? { toolInvocationGuard: this.managedToolInvocationGuard }
              : {}),
            ...(restoreOptions && sessionId
              ? {
                  sessionRestore: {
                    projectionSource: (restoreSessionId) => {
                      const worktreeRoot = settings?.merged?.worktree?.root;
                      return new SessionService(cwd, {
                        runtimeBaseDir: Storage.getRuntimeBaseDir(),
                        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                      }).readRestoreProjection(
                        restoreSessionId,
                        restoreOptions,
                      );
                    },
                  },
                }
              : {}),
          }
        : undefined,
      agentHostReadOnly ? undefined : buildEnabledSkillNamesProvider(settings),
      settings.user.path,
    );
    sandboxGuards.assertSandboxSessionConfigPreserved(this.config, config);
    // /clear rotates the recording ID while the ACP transport keeps its ID.
    const transportSessionId = normalizeSessionIdForLookup(
      config.getSessionId(),
    );
    if (
      this.isTrustedManagedParent() &&
      process.env[QWEN_CODE_SERVE_ENV] === '1' &&
      !provisionalWorkspace &&
      !agentHostReadOnly
    ) {
      config.bindProjectMemoryToWorkspace(
        this.config.getProjectMemoryOwner().memoryBaseDir,
      );
      if (
        executionEngine !== 'managed' &&
        this.hostExecutionEngine !== 'managed' &&
        !this.conversationsRuntimeProvenance
      ) {
        config.restoreSessionImages = async (history) => {
          const { restoreSessionImages } = await import(
            './session/restore-session-images.js'
          );
          await restoreSessionImages(config, history, transportSessionId);
        };
      }
    }
    workflowAncestorTrustSession.config = config;
    workflowAncestorTrustSession.sessionId = transportSessionId;
    if (sessionSource) {
      config.setSessionSource(sessionSource.sourceType, sessionSource.sourceId);
    }
    config.setArtifactSnapshotsEnabled(
      !agentHostReadOnly && this.isTrustedManagedParent(),
    );
    const clientMeta = this.clientCapabilities?._meta;
    if (!agentHostReadOnly && clientMeta?.[META_KEYS.goalProposals] === true) {
      config.setGoalProposalHostSupported(true);
    }
    if (
      !agentHostReadOnly &&
      this.isTrustedManagedParent() &&
      clientMeta?.[META_KEYS.asyncQuestions] === true
    ) {
      config.setAsyncUserQuestionHostSupported(true);
    }
    const sessionSandboxed = Boolean(config.getShellExecutionSandbox?.());
    const skipSessionMcp = agentHostReadOnly || sessionSandboxed;
    // Only the daemon bridge, whose Web Shell renders MCP Apps, declares this;
    // TUI, headless, editor and channel clients never receive Generated UI.
    if (mcpAppHostSupported && !sessionSandboxed) {
      config.setMcpAppHostSupported(true);
    }
    this.initializingHookConfigs.add(config);
    if (chatRecording !== false) {
      this.initializingConfigs.add(config);
    }
    try {
      this.assertManagedSessionAdmission(executionEngine);
      initialCwd.assertConfigAllowed(config, initialWorkingDir);
      if (this.isTrustedManagedParent()) {
        // A child carrying the Conversations provenance marker writes through
        // the mandatory session writer lease and may reclaim a provably dead
        // same-domain writer; ordinary managed children keep the container
        // contract.
        config.setSessionWriterReclaimPolicy(
          this.conversationsRuntimeProvenance ? 'local' : 'never',
        );
        config.setSessionWriterTakeoverPolicy('certified');
      }
    } catch (error) {
      return this.cleanupAfterRequestFailure(error, () =>
        this.cleanupUnstoredConfig(config),
      );
    }
    // Ordinary ACP sessions explicitly enable checkpoints so /rewind works
    // across daemon resume. Agent Host sessions must remain workspace-read-only.
    const effectiveInitializeOptions: ConfigInitializeOptions =
      agentHostReadOnly
        ? {
            ...initializeOptions,
            skipHooks: true,
            skipMcpDiscovery: true,
            skipSkillManager: true,
            skipFileCheckpointing: true,
            lenientToolWarmup: true,
          }
        : applyStandbyDeferredInitOptions(
            initializeOptions,
            this.standbyOnlyLightweightBootstrap &&
              !(this.standbyWatcherLifecycle?.hasFirstTurnSettled() ?? false),
          );
    if (
      !sessionSandboxed &&
      !effectiveInitializeOptions.skipFileCheckpointing &&
      typeof config.enableFileCheckpointing === 'function'
    ) {
      config.enableFileCheckpointing();
    }
    // Reverse tool channel (issue #5626, Phase 2). Runtime-added MCP servers
    // (notably client-hosted/extension SDK servers registered via
    // `workspaceMcpRuntimeAdd`) live in a private per-Config map that
    // `loadCliConfig` does NOT re-read — it only reloads the settings layer.
    // A session created AFTER a client MCP server was registered would
    // therefore start with an empty runtime overlay and never discover the
    // client-hosted tools, so a model-driven `tools/call` for them would fail
    // with "not found in registry". Copy the bootstrap/workspace Config's
    // runtime servers onto the new session Config BEFORE `config.initialize()`
    // so its discovery pass picks them up and binds THIS session's
    // `sendSdkMcpMessage` (SDK servers route through the per-session callback).
    // Guarded + additive: no runtime servers ⇒ no-op, and settings-based MCP
    // servers (already re-read by `loadCliConfig`) are untouched.
    if (
      !skipSessionMcp &&
      typeof this.config.getRuntimeMcpServers === 'function' &&
      typeof config.addRuntimeMcpServer === 'function'
    ) {
      const bootstrapRuntimeMcpServers = this.config.getRuntimeMcpServers();
      for (const [runtimeServerName, runtimeServerConfig] of Object.entries(
        bootstrapRuntimeMcpServers,
      )) {
        config.addRuntimeMcpServer(runtimeServerName, runtimeServerConfig);
      }
    }
    // Inject the workspace-shared MCP transport pool BEFORE
    // `config.initialize()` so the ToolRegistry picks it up.
    if (
      !skipSessionMcp &&
      this.mcpPool !== undefined &&
      typeof config.setMcpTransportPool === 'function'
    ) {
      config.setMcpTransportPool(this.mcpPool);
    }
    // Register the MCP budget-event callback BEFORE `config.initialize()`
    // so it catches events from both synchronous and background discovery.
    const wiredSessionId =
      typeof config.getSessionId === 'function'
        ? config.getSessionId()
        : undefined;
    // When the workspace-scoped budget controller is active, skip the
    // per-session callback to prevent double-firing. Daemons without
    // a configured budget keep the per-session callback.
    const skipPerSessionBudgetCallback = this.workspaceMcpBudget !== undefined;
    if (
      !skipSessionMcp &&
      !skipPerSessionBudgetCallback &&
      typeof config.setMcpBudgetEventCallback === 'function' &&
      wiredSessionId !== undefined
    ) {
      const acpSessionId = wiredSessionId;
      config.setMcpBudgetEventCallback((event) => {
        sessionIdContext.run(config.getSessionId(), () => {
          // Fire-and-forget. `.catch` suppresses unhandled rejections
          // and logs at debug level for operator visibility.
          void notifyDaemon(
            this.connection,
            CHILD_NOTIFICATIONS.mcpBudgetEvent,
            { v: 1, sessionId: acpSessionId, ...event },
          ).catch((err: unknown) => {
            debugLogger.debug(
              `MCP budget extNotification dropped ` +
                `(session=${acpSessionId}, kind=${event.kind}): ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
          });
        });
      });
    }
    if (!provisionalWorkspace && chatRecording !== false) {
      this.bindSessionSourceService(config);
      this.bindGeneratedUiStateService(config);
    }
    // A hidden agent session the session-agents orchestrator planned. Looked
    // up before `initialize()` so the session is marked before its tools are
    // built (see Config.markSessionAgentSession). A plain read of
    // daemon-written state; the claim itself is still only `sourceType`.
    let sessionAgentBinding: SessionAgentNativeBinding | undefined;
    try {
      if (
        sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE &&
        sessionSource.sourceId
      ) {
        sessionAgentBinding = await findSessionAgentBinding(
          cwd,
          wiredSessionId,
          sessionSource.sourceId,
        );
        if (
          sessionAgentBinding &&
          typeof config.markSessionAgentSession === 'function'
        ) {
          config.markSessionAgentSession();
        }
      }
      await config.initialize({
        ...effectiveInitializeOptions,
        workspaceSessionCache:
          effectiveInitializeOptions.workspaceSessionCache ??
          (!provisionalWorkspace &&
          !agentHostReadOnly &&
          chatRecording !== false
            ? this.workspaceSessionCache
            : undefined),
        // Reverse tool channel (issue #5626, Phase 2): bind the session
        // manager's SDK MCP callback to the `client_mcp/message` ext-method so a
        // client-hosted (extension) MCP server added at runtime reaches the
        // daemon WS. Servers that aren't client-hosted never use this callback
        // (the daemon only adds SDK-type runtime servers for client MCP).
        sendSdkMcpMessage: agentHostReadOnly
          ? undefined
          : this.buildClientMcpSender(wiredSessionId),
      });
      this.emittedConfigWarnings = emitAcpConfigWarnings(
        config,
        this.emittedConfigWarnings,
        this.config,
      );
      // initialize() creates the definition manager. Resolve the identity
      // afterwards, but before publishing or prompting this session.
      if (sessionSource?.sourceType === AGENT_SESSION_SOURCE_TYPE) {
        if (!sessionSource.sourceId) {
          throw RequestError.invalidParams(
            undefined,
            'An agent session must name the agent it is',
          );
        }
        // Refuse, rather than silently continuing as an ordinary session. A
        // downgrade would hand the client a session it believes is an agent's:
        // it would carry the agent's name and be resumed as that agent later,
        // with none of the persona or tools that make the claim true.
        // Guarded like the other optional Config reads in this file. Absent
        // means not enabled, which refuses — the safe direction here, since the
        // alternative is granting an agent persona on a Config that cannot say
        // whether the operator opted in.
        // A remote Host runs a coordinator's turn under a binding its daemon
        // wrote for that turn (`remotePersona`); being a runtime does not
        // require this workspace to run collaboration itself (session-multi-agent design §8-5).
        const remotePersona = sessionAgentBinding?.remotePersona;
        const collaborationEnabled =
          remotePersona !== undefined ||
          (typeof config.isAgentCollaborationEnabled === 'function' &&
            config.isAgentCollaborationEnabled());
        if (!collaborationEnabled) {
          throw RequestError.invalidParams(
            undefined,
            'Agent collaboration is disabled on this daemon (experimental.agentCollaboration)',
          );
        }
        // Server binding. `sourceType` and `sourceId` both arrive from the
        // client, so on their own they are a claim, not a credential — without
        // this check any caller with daemon access could ask for an agent's
        // persona. What makes the claim true is a session-agents binding,
        // persisted by the orchestrator, that planned this very session id
        // for a live run of that agent (looked up above). Deliberately not
        // gated on the opt-in: with collaboration on is exactly when the
        // check has to hold.
        if (!sessionAgentBinding) {
          throw RequestError.invalidParams(
            undefined,
            'No dispatched run claims this session for that agent',
          );
        }
        let personaModel: string | undefined;
        if (remotePersona) {
          // Not in this Host's roster: the coordinator sent the persona. No
          // tool allowlist — every tool stays behind approval, which round-
          // trips to the coordinator's session.
          config.applyWorkspaceAgentPersona(
            buildRemoteSessionAgentSystemPrompt(remotePersona),
            remotePersona.name,
            undefined,
          );
          personaModel = remotePersona.model;
        } else {
          const persona = await resolveAgentPersona(
            config,
            sessionSource.sourceId,
          );
          if (persona.status !== 'resolved') {
            throw RequestError.invalidParams(undefined, persona.error);
          }
          config.applyWorkspaceAgentPersona(
            persona.systemPrompt,
            persona.agent.name,
            persona.toolConfig.executionAllowedTools,
            persona.toolConfig.disallowedTools,
          );
          personaModel = persona.model;
        }
        const currentAuthType = config.getModelsConfig().getCurrentAuthType();
        const model = resolveModelId(personaModel, {
          ...buildModelIdContext(config),
          currentModel: undefined,
          currentAuthType,
        });
        if (model?.authType && model.authType !== currentAuthType) {
          await config.switchModel(model.authType, model.modelId, {
            requireCachedCredentials:
              model.authType === AuthType.QWEN_OAUTH &&
              model.authType !== currentAuthType,
          });
        } else if (model) {
          await config.setModel(model.modelId, { reason: 'workspace-agent' });
        }
        await config.getLlmClient().refreshSystemInstruction();
      }
      this.assertManagedSessionAdmission(executionEngine);
    } catch (error) {
      return this.cleanupAfterRequestFailure(error, () =>
        this.cleanupUnstoredConfig(config),
      );
    }
    if (!provisionalWorkspace && !agentHostReadOnly) {
      const hk = () =>
        startNonInteractiveOpenAILogHousekeeping(config, settings);
      deferBehindFirstTurnGate(config, hk, hk);
    }
    // ACP sessions served to browser clients are interactive: MCP tools can
    // arrive progressively, but session creation/loading must not wait for a
    // slow or wedged server discovery.
    if (!provisionalWorkspace && !agentHostReadOnly) {
      void this.surfaceMcpFailuresWhenReady(config);
    }
    return config;
  }

  private bindGeneratedUiStateService(config: Config): void {
    if (!this.isTrustedManagedParent() || !config.getChatRecordingService())
      return;
    config.setGeneratedUiStateServiceFactory(() => {
      const sessionId = config.getSessionId();
      const recording = config.getChatRecordingService();
      const sessions = config.getSessionService();
      return new GeneratedUiStateService({
        load: async () => {
          if (!recording) return { unavailable: true };
          await recording.flush();
          return sessions.readGeneratedUiStates(sessionId);
        },
        persist: async (payload, generation) => {
          if (!recording) throw new Error('Chat recording unavailable');
          await recording.recordGeneratedUiState(payload, generation);
        },
        branchGeneration: () => recording?.getBranchGeneration() ?? 0,
      });
    });
  }

  private bindSessionSourceService(config: Config): void {
    if (this.isTrustedManagedParent() && config.getChatRecordingService()) {
      config.setSessionSourceServiceFactory(() => {
        const sourceSessionId = config.getSessionId();
        const recording = config.getChatRecordingService();
        const sourceSessions = config.getSessionService();
        const workspaceCwd = config.storage.getProjectRoot();
        return new SessionSourceService({
          sessionId: sourceSessionId,
          workspaceCwd: () => workspaceCwd,
          load: async () => {
            if (!recording)
              throw new SessionSourceError(
                'source_persistence_unavailable',
                'Chat recording service unavailable',
              );
            await recording.flush();
            return sourceSessions.readSessionSources(sourceSessionId);
          },
          persist: async (snapshot) => {
            if (!recording)
              throw new SessionSourceError(
                'source_persistence_unavailable',
                'Chat recording service unavailable',
              );
            await recording.recordSessionSourcesSnapshot(snapshot);
          },
          notify: (revision) =>
            notifyDaemon(this.connection, CHILD_NOTIFICATIONS.sourcesChanged, {
              sessionId: sourceSessionId,
              revision,
            }),
        });
      });
    }
  }

  private async surfaceMcpFailuresWhenReady(config: Config): Promise<void> {
    try {
      await config.waitForMcpReady();
    } catch (err) {
      debugLogger.error(
        `MCP discovery readiness failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const failedMcpServers =
      typeof config.getFailedMcpServerNames === 'function'
        ? config.getFailedMcpServerNames()
        : [];
    if (failedMcpServers.length > 0) {
      process.stderr.write(
        `Warning: MCP server(s) failed to start: ${failedMcpServers.join(', ')}. ` +
          `Continuing with built-in tools and any servers that did connect.\n`,
      );
    }
  }

  private async refreshAuthWithPersistedReasoning(
    config: Config,
    settings: LoadedSettings,
    authType: AuthType,
    authMode?: AuthRefreshMode,
    subscriptionFallbackModel?: string,
  ): Promise<void> {
    if (subscriptionFallbackModel === undefined) {
      await config.refreshAuth(authType, authMode);
    } else {
      await config.refreshAuth(authType, authMode, subscriptionFallbackModel);
    }
    const selection = config.hasWorkspaceModelReasoningPreference?.()
      ? undefined
      : parseReasoningSelection(settings.merged.model?.reasoningEffort);
    if (!selection || selection === REASONING_EFFORT_DEFAULT) {
      return;
    }
    const generation = config.getContentGeneratorConfig?.();
    const modelId = generation?.model ?? config.getModel();
    const requestModel = getRequestModel(generation ?? {}, modelId);
    const modelReasoning = getConfiguredModelReasoning(config, modelId);
    if (
      !isReasoningSelectionSupported(
        requestModel,
        selection,
        requestModel === modelId && generation?.thinkingMandatory === true,
        modelReasoning,
      )
    ) {
      return;
    }
    if (restoreFixedReasoningSelection(config, settings, undefined)) return;
    const resolved = generation && resolveReasoningForModel(config, generation);
    if (generation && modelReasoning && !modelReasoning.toggleOnly) {
      clearReasoningRequestOverrides(generation, config);
    }
    if (
      selection === REASONING_EFFORT_NONE ||
      (generation &&
        (resolved?.profile === 'deepseek-anthropic' ||
          getDeepSeekReasoningState(generation, resolved)))
    ) {
      applyReasoningSelection(config, selection);
    }
  }

  private async restoreSessionModel(
    config: Config,
    settings: LoadedSettings,
    projection: SessionRestoreProjection | undefined,
    authenticate: () => Promise<void>,
    allowSubscriptionStartupFallback = false,
  ): Promise<void> {
    const subscriptionFallbackModel = allowSubscriptionStartupFallback
      ? getSubscriptionStartupFallbackModel(
          settings,
          config.getModelsConfig().getCurrentAuthType(),
          config,
        )
      : undefined;
    try {
      await restoreSessionModelThenAuthenticate(
        config,
        projection,
        authenticate,
        subscriptionFallbackModel,
        settings.merged.security?.auth?.enforcedType,
        this.clientCapabilities?.auth?.terminal,
      );
    } catch (error) {
      const auth = settings.merged.security?.auth;
      if (
        auth?.selectedType !== AuthType.QWEN_SUBSCRIPTION ||
        !(error instanceof Error && isSubscriptionSessionExpired(error.cause))
      ) {
        throw error;
      }

      // A signed-out workspace subscription can shadow a saved user model.
      // Only recover with that selection if the workspace can still use its route.
      const user = settings.user.settings;
      const selectedType = user.security?.auth?.selectedType;
      const modelId = user.model?.name;
      const baseUrl = user.model?.baseUrl;
      if (
        !selectedType ||
        selectedType === AuthType.QWEN_SUBSCRIPTION ||
        selectedType === AuthType.QWEN_OAUTH ||
        !modelId
      ) {
        throw error;
      }
      try {
        const authType = resolveModelSelectionAuthType(
          selectedType,
          modelId,
          settings.merged.modelProviders,
          settings.merged.providerProtocol,
          baseUrl,
        );
        if (
          (!auth.enforcedType || auth.enforcedType === authType) &&
          config.getResolvedModelConfig(authType, modelId, baseUrl)
        ) {
          await config.switchModel(authType, modelId, { baseUrl });
          await authenticate();
          return;
        }
      } catch (fallbackError) {
        debugLogger.debug(
          'Could not restore with saved user model',
          fallbackError,
        );
      }
      throw error;
    }
  }

  private canUseSubscriptionStartupFallback(
    executionEngine: SessionExecutionEngine | undefined,
    sessionSource: SessionSource | undefined,
  ): boolean {
    return (
      executionEngine !== 'managed' &&
      sessionSource?.sourceType !== AGENT_SESSION_SOURCE_TYPE &&
      sessionSource?.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE &&
      !isReservedStandaloneSessionSourceType(sessionSource?.sourceType) &&
      this.argv.model === undefined &&
      this.argv.authType === undefined
    );
  }

  private async ensureAuthenticated(
    config: Config,
    settings: LoadedSettings,
    allowSubscriptionStartupFallback = false,
  ): Promise<void> {
    const enforcedType = settings.merged.security?.auth?.enforcedType;
    const selectedType = config.getModelsConfig().getCurrentAuthType();
    if (!selectedType) {
      throw RequestError.authRequired(
        {
          authMethods: pickAuthMethodsForAuthRequired(
            undefined,
            enforcedType,
            this.clientCapabilities?.auth?.terminal,
          ),
        },
        'Use /auth to sign in or configure a model first.',
      );
    }

    try {
      await this.refreshAuthWithPersistedReasoning(
        config,
        settings,
        selectedType,
        true,
        allowSubscriptionStartupFallback
          ? getSubscriptionStartupFallbackModel(settings, selectedType, config)
          : undefined,
      );
    } catch (e) {
      debugLogger.error(`Authentication failed: ${e}`);
      const error = RequestError.authRequired(
        {
          authMethods: pickAuthMethodsForAuthRequired(
            selectedType,
            enforcedType,
            this.clientCapabilities?.auth?.terminal,
          ),
        },
        'Authentication failed: ' + (e as Error).message,
      );
      error.cause = e;
      throw error;
    }
  }

  /**
   * Pins the workflow gate of every live Session whose effective gate
   * actually changes to `enabled`, dropping the bound plan revision on those
   * sessions, then records `enabled` as the daemon-held override. The no-op
   * decision is per-session because neither caller's own state can answer it:
   * on a first UI write the override is still `undefined` although sessions
   * already derive the pushed value from settings (a shadowed workspace
   * write), and a reload diff can fire against a stale settings view that the
   * UI write path never updated. Each session's live value is read BEFORE the
   * field reassignment below so a pinned provider cannot report the new value
   * as its "before" state. The provider reads the field rather than capturing
   * a value so a later re-derivation (a settings-file reload) reaches
   * sessions that were pinned earlier. Returns the number of sessions whose
   * gate changed.
   */
  private applySessionWorkflowOverrideToLiveSessions(enabled: boolean): number {
    let sessionsUpdated = 0;
    for (const session of this.sessions.values()) {
      const config = session.getConfig();
      if (config.isSessionWorkflowEnabled?.() === enabled) {
        continue;
      }
      config.setSessionWorkflowEnabledProvider?.(
        () => this.sessionWorkflowEnabledOverride === true,
      );
      session.clearActiveTodoPlanRevision();
      sessionsUpdated++;
    }
    this.sessionWorkflowEnabledOverride = enabled;
    return sessionsUpdated;
  }

  private setupFileSystem(config: Config): void {
    if (!this.clientCapabilities?.fs || config.getShellExecutionSandbox?.())
      return;
    const writeStaging = resolveTrustedSameHostStaging(
      this.isTrustedManagedParent(),
      this.clientCapabilities._meta,
    );
    const acpFileSystemService = new AcpFileSystemService(
      this.connection,
      config.getSessionId(),
      this.clientCapabilities.fs,
      config.getFileSystemService(),
      {
        localReadRoots: () =>
          Storage.runWithResolvedRuntimeBaseDir(
            config.getSessionRuntimeBaseDir(),
            () => buildAcpLocalReadRoots(config),
          ),
        ...(writeStaging ? { writeStaging } : {}),
      },
    );
    config.setFileSystemService(acpFileSystemService);
  }

  /**
   * `retry` or `rerun` of a run no registry here holds: one a previous daemon
   * process ran, or one this session's registry has evicted. Its snapshot is
   * the only record left of what it ran and with what.
   */
  private async restartWorkflowRunFromHistory(
    sessionId: string,
    config: Config,
    action: 'retry' | 'rerun',
    runId: string,
    mutationClaim: string,
  ): Promise<SessionWorkflowTaskActionResult> {
    // The id is joined into paths under the runs directory. A live registry
    // entry vouched for it until now; a client's `taskId` does not.
    if (!isWorkflowRunId(runId)) return { changed: false };
    const registry = config.getWorkflowRunRegistry();
    // A run whose process exited mid-run has only the snapshot of an earlier
    // attempt until its checkpoint is claimed. Claimed before the lock below,
    // which the claim takes too.
    await claimInterruptedWorkflowRun(config, runId);
    const attempt = await tryWithWorkflowTaskMutation(
      mutationClaim,
      async (): Promise<SessionWorkflowTaskActionResult> => {
        // Under this lock no start of the run can begin in this process —
        // the runner takes the same lock to resume — so nothing read below
        // goes stale before the retry registers.
        const current = registry.get(runId);
        if (current) return { changed: false, status: current.status };
        // A run that is live is not history, whatever its snapshot says:
        // starting here, settling here under a handle its evicted entry no
        // longer shows (terminal entries are capped), or running in a
        // sibling session. A rerun takes a new run id and so cannot corrupt
        // the live run, but it would spend a second run's worth of tokens
        // on work already in flight — and the live path refuses it too,
        // because a live entry is not in a terminal state.
        if (
          QwenAgent.isWorkflowRunLiveInRegistry(registry, runId) ||
          this.isWorkflowRunLiveOutsideSession(sessionId, runId)
        ) {
          return { changed: false };
        }
        const snapshot = await readWorkflowSnapshot(config, runId);
        if (!snapshot) return { changed: false };
        if (
          (action === 'retry' && snapshot.status !== 'failed') ||
          (!snapshot.script && !snapshot.scriptPath)
        ) {
          return { changed: false, status: snapshot.status };
        }
        // A checkpoint the claim above left in place records a process that
        // has not been seen to exit: one still running here, one on another
        // machine (never claimed, because its liveness cannot be observed),
        // or one whose pid a live process has since reused. Resuming under
        // its run id would put a second runner on its journal, so the retry
        // is refused — and named, because from the run's history alone a
        // client cannot tell this from an unknown run id, and because the
        // way forward is a rerun, which takes a new run id and leaves this
        // journal alone.
        const checkpoint =
          action === 'retry'
            ? await readWorkflowCheckpoint(config, runId)
            : undefined;
        if (checkpoint) {
          throw RequestError.invalidParams(
            { errorKind: 'workflow_run_live_elsewhere' },
            `Workflow run ${runId} is recorded as running in another process (host ${checkpoint.hostname}, pid ${checkpoint.pid}), so retrying it here would run two copies against its journal. Rerun it instead: that starts a new run id and leaves this one alone.`,
          );
        }
        // Starting a run from history with the wrong args is worse than
        // refusing it: the journal's key chain is rooted in a hash of the
        // args, so a retry that supplies none replays nothing and
        // re-dispatches every agent under the old run id, while the script
        // reads `args` as undefined. A snapshot written before args were
        // kept cannot say whether the run had any, so it is refused for the
        // same reason as one whose args were too large — the cost is a
        // legacy run that truly had none, which a relaunch covers.
        // The same answer the task projection reports as `argsUnavailable`,
        // so a client is never offered an action this refuses.
        const unavailable = snapshotArgsUnavailable(snapshot);
        const startedWith =
          unavailable === 'omitted'
            ? 'args too large to keep in its history'
            : unavailable === 'unrecorded'
              ? 'args this daemon recorded before it kept them, so its history cannot say what they were'
              : undefined;
        if (startedWith) {
          throw RequestError.invalidParams(
            { errorKind: 'workflow_args_unavailable' },
            `Workflow run ${runId} was launched with ${startedWith}, so it cannot be ${action === 'retry' ? 'retried' : 'rerun'} from there. Start it again with run-saved or run-script and the args it should have.`,
          );
        }
        return this.startWorkflowRestart(config, action, {
          runId,
          status: snapshot.status,
          script: snapshot.script,
          ...(snapshot.scriptPath ? { scriptPath: snapshot.scriptPath } : {}),
          args: snapshot.args,
          ...(snapshot.sourceRef ? { sourceRef: snapshot.sourceRef } : {}),
          ...(snapshot.workflowName
            ? { workflowName: snapshot.workflowName }
            : {}),
        });
      },
    );
    return attempt.acquired ? attempt.value : { changed: false };
  }

  /**
   * Start a `retry` (same run id, resuming its journal) or `rerun` (new run
   * id) of `source`. The caller holds the run's mutation lock and has
   * checked that the action applies.
   */
  private async startWorkflowRestart(
    config: Config,
    action: 'retry' | 'rerun',
    source: WorkflowRestartSource,
  ): Promise<SessionWorkflowTaskActionResult> {
    const registry = config.getWorkflowRunRegistry();
    const workflowTool = config.getToolRegistry().getTool(ToolNames.WORKFLOW);
    if (!isSessionOwnedWorkflowTool(workflowTool)) {
      throw RequestError.invalidParams(
        undefined,
        `The workflow tool is unavailable; cannot ${action} this run.`,
      );
    }
    let readableScriptPath: string | undefined;
    if (source.scriptPath) {
      try {
        await resolveSavedWorkflowScript(
          { scriptPath: source.scriptPath },
          config,
        );
        readableScriptPath = source.scriptPath;
      } catch {
        readableScriptPath = undefined;
      }
    }
    if (!readableScriptPath && !source.script) {
      return { changed: false, status: source.status };
    }
    const startParams: Omit<WorkflowParams, 'run_in_background'> = {
      ...(readableScriptPath
        ? { scriptPath: readableScriptPath }
        : { script: source.script }),
      args: source.args,
      ...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
      ...(action === 'retry' ? { resumeFromRunId: source.runId } : {}),
    };
    const result = await startSessionOwnedWorkflow(
      workflowTool,
      startParams,
      readableScriptPath ? source.workflowName : undefined,
    );
    if (action === 'rerun') {
      const rerunTask = result.workflowRunId
        ? registry.get(result.workflowRunId)
        : undefined;
      if (rerunTask) {
        registry.setLineage(rerunTask.runId, source.runId, 'rerun');
      }
      return rerunTask
        ? {
            changed: true,
            status: rerunTask.status,
            taskId: rerunTask.runId,
          }
        : { changed: false, status: source.status };
    }
    // `execute()` reports a start that never registered — a cancel landing
    // in the retry's starting window, whether from `cancelStarting` or a
    // session dispose — by omitting `workflowRunId`, the same shape the
    // rerun and run-saved branches gate on. Answering `changed: true` there
    // tells the client a run exists that nothing will ever progress.
    return result.workflowRunId
      ? {
          changed: true,
          status: registry.get(result.workflowRunId)?.status,
        }
      : { changed: false, status: source.status };
  }

  /**
   * All sessions in this child share one workflow snapshot store but each
   * keeps a private run registry, so one session's history deletion must
   * see every sibling registry — or it can delete a run another session
   * is still executing or settling. A handle outlives the terminal
   * transition until the snapshot write lands, so it blocks too.
   *
   * R7-10: iterating `this.sessions` alone left a blind spot the width of
   * a whole run. A workflow can outlive its owning session's removal —
   * explicit close/kill/shutdown use force semantics, and a background
   * run owns a detached controller — so once `removeStoredSessionEntry`
   * deleted the session, a still-settling run became invisible here and
   * unreachable by the delete handler's sibling `removeTerminal` loop. A
   * sibling `delete-history` then passed every check, removed the LIVE
   * run's journal directory and snapshot, and answered `{changed: true}`;
   * the orphan kept going and its settlement `writeWorkflowSnapshot`
   * recreated the file — resurrection, plus a run whose journal was rm'd
   * under it.
   *
   * The repair has two halves. `Session.dispose()` now aborts its
   * workflow registry the way it already aborts the agent registry, so an
   * orphan settles instead of running on; and the registry of a removed
   * session stays reachable here until its runs drain, so the gate keeps
   * answering for the settlement window that abort cannot compress to
   * zero (the handle is released only after the snapshot write lands).
   */
  private isWorkflowRunLiveOutsideSession(
    excludeSessionId: string,
    runId: string,
  ): boolean {
    for (const [sessionId, session] of this.sessions) {
      if (sessionId === excludeSessionId) continue;
      if (
        QwenAgent.isWorkflowRunLiveInRegistry(
          session.getConfig().getWorkflowRunRegistry(),
          runId,
        )
      ) {
        return true;
      }
    }
    this.pruneDrainedWorkflowRegistries();
    for (const registry of this.detachedWorkflowRegistries) {
      if (QwenAgent.isWorkflowRunLiveInRegistry(registry, runId)) return true;
    }
    return false;
  }

  private static isWorkflowRunLiveInRegistry(
    registry: WorkflowRunRegistry,
    runId: string,
  ): boolean {
    if (registry.isStarting?.(runId)) return true;
    const entry = registry.get(runId);
    if (entry && !isTerminalWorkflowStatus(entry.status)) return true;
    return registry.getHandle(runId) !== undefined;
  }

  /**
   * Registries of removed sessions are retained only while they still
   * hold work — an aborted run keeps its handle until settlement releases
   * it. Dropping drained ones keeps this from becoming a leak that grows
   * with every closed session.
   */
  private pruneDrainedWorkflowRegistries(): void {
    for (const registry of this.detachedWorkflowRegistries) {
      if (!QwenAgent.isWorkflowRegistryDraining(registry)) {
        this.detachedWorkflowRegistries.delete(registry);
      }
    }
  }

  /** Still holding work: an active entry, or a handle awaiting settlement. */
  private static isWorkflowRegistryDraining(
    registry: WorkflowRunRegistry,
  ): boolean {
    if (registry.hasRunningEntries?.()) return true;
    return (
      registry.list?.().some((entry) => registry.getHandle(entry.runId)) ??
      false
    );
  }

  private async createAndStoreSession(
    config: Config,
    settings: LoadedSettings,
    sessionData?: ResumedSessionData,
    options: {
      replayHistory?: boolean;
      enableLiveScreenContext?: boolean;
      deferWorkspaceActivation?: boolean;
      deferAutomaticWorkUntilCwdRestore?: boolean;
      configProviderRevision?: number;
      settingsSnapshot?: SessionSettingsSnapshotState;
      fileDerivedApprovalMode?: ApprovalMode;
      beforeDeferredWorkspaceActivation?: () => Promise<void>;
      prepareBeforeSessionCreate?: () => Promise<void>;
      beforeSessionPublish?: () => void;
      primeSession?: (session: Session) => void;
      beforeStartPostReplayServices?: (session: Session) => Promise<void>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Session> {
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);
    const sessionId = normalizeSessionIdForLookup(config.getSessionId());
    const llmClient = config.getLlmClient();
    const needsInitialize = !llmClient.isInitialized();

    if (needsInitialize && options.deferWorkspaceActivation !== true) {
      await llmClient.initialize(undefined, options.signal);
    }
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);

    this.assertHostedSessionIdAvailable(sessionId);

    await options.prepareBeforeSessionCreate?.();
    options.signal?.throwIfAborted();
    this.assertManagedSessionAdmission(this.hostExecutionEngine);
    this.assertHostedSessionIdAvailable(sessionId);
    const session: Session = new Session(
      sessionId,
      config,
      this.connection,
      settings,
      (operation) => this.runExclusiveHistoryMutation(sessionId, operation),
      () => this.activeWorkReporter?.notifyChanged(),
      undefined,
      (runId) => this.isWorkflowRunLiveOutsideSession(sessionId, runId),
      (deliveries) => this.expireHostedPeerDeliveries(deliveries),
      acpModRowSites(this.clientCapabilities),
      process.env[QWEN_CODE_SERVE_ENV] === '1'
        ? async (effort) => {
            if (this.sessions.get(sessionId) !== session) {
              throw RequestError.invalidParams(undefined, 'Session changed');
            }
            const previousValue = this.buildConfigOptions(
              session.getConfig(),
              session.getDefaultReasoningConfig(),
            ).find(
              (candidate) => candidate.id === 'reasoning_effort',
            )?.currentValue;
            const { configOptions, _meta } = await this.setSessionConfigOption({
              sessionId,
              configId: 'reasoning_effort',
              value: effort,
              _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
            });
            const nextValue = configOptions.find(
              (candidate) => candidate.id === 'reasoning_effort',
            )?.currentValue;
            const mergedMeta = withReasoningEffortChangeMeta(
              _meta as Record<string, unknown> | undefined,
              previousValue,
              nextValue,
            );
            await session.sendUpdate({
              sessionUpdate: 'config_option_update',
              configOptions,
              ...(mergedMeta ? { _meta: mergedMeta } : {}),
            });
          }
        : undefined,
      this.clientCapabilities,
    );
    if (options.deferAutomaticWorkUntilCwdRestore) {
      session.deferAutomaticWorkUntilCwdRestore();
    }
    const replaySessionHistory = async () => {
      if (
        options.replayHistory === false ||
        !sessionData?.conversation.messages
      ) {
        return;
      }
      await session.replayHistory(
        sessionData.conversation.messages,
        sessionData.historyGaps,
      );
      try {
        await session.publishRecoveredGoalState(
          sessionData.conversation.messages,
        );
      } catch (error) {
        debugLogger.debug(
          `Failed to publish recovered Goal state: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };
    if (options.deferWorkspaceActivation === true) {
      session.installManagedConversationActivation(
        async () => {
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          const settingsReloaded =
            settings.reloadScopesFromDiskAtomically?.([
              SettingScope.User,
              SettingScope.Workspace,
            ]) !== false;
          if (settingsReloaded) {
            reloadWorkspaceEnvironment(
              this.config.getTargetDir(),
              config.getTargetDir(),
              settings.merged,
              settings.isTrusted
                ? settings.workspace?.settings?.env
                : undefined,
            );
            this.workspaceSessionCache.invalidateOwnWorkspaceEnv();
          } else {
            debugLogger.warn(
              'Deferred session settings reload failed; keeping current environment',
            );
          }
          if (options.beforeDeferredWorkspaceActivation) {
            await options.beforeDeferredWorkspaceActivation();
          } else {
            await this.ensureAuthenticated(config, settings);
          }
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          await config.activateProvisionalWorkspace();
          this.assertManagedSessionAdmission(this.hostExecutionEngine);
          this.bindSessionSourceService(config);
          this.bindGeneratedUiStateService(config);
          await config.registerSessionSourceTool();
          await config.getLlmClient().setTools();
          this.setupFileSystem(config);
          config.hydrateSessionRestoreFileHistory?.();
          if (sessionData?.fileHistorySnapshots?.length) {
            config
              .getFileHistoryService()
              .restoreFromSnapshots(sessionData.fileHistorySnapshots);
          }
          await replaySessionHistory();
          await options.beforeStartPostReplayServices?.(session);
          await config.getLlmClient().refreshStartupContextReminder();
          session.installMods();
          config.finalizeSessionRestore?.();
          startNonInteractiveOpenAILogHousekeeping(config, settings);
        },
        () => {
          void this.surfaceMcpFailuresWhenReady(config);
        },
      );
    }
    let published = false;
    try {
      // After `new Session` (which wires the spawner the tool needs) and before
      // the session is published: the permission check is async, and the tool
      // must be declared before the first prompt can be served.
      if (
        this.isTrustedManagedParent() &&
        this.clientCapabilities?._meta?.[DESKTOP_PROJECT_CAPABILITY] === true &&
        this.hostExecutionEngine !== 'managed' &&
        config.getSessionExecutionEngine?.() !== 'managed' &&
        !config.getShellExecutionSandbox?.() &&
        !['agent-host', 'channel'].includes(
          config.getSessionSourceType?.() ?? '',
        )
      ) {
        const subChanged = Boolean(
          await registerCreateSubSessionTool(config, { deferSetTools: true }),
        );
        const desktopChanged = Boolean(
          await registerDesktopProjectTool(config, { deferSetTools: true }),
        );
        if (subChanged || desktopChanged) {
          const llmClient = config.getLlmClient();
          await llmClient.setTools();
          if (subChanged) {
            await llmClient.refreshStartupContextReminder?.();
            await llmClient.refreshSystemInstruction?.();
          }
        }
      } else {
        await registerCreateSubSessionTool(config);
      }
      options.signal?.throwIfAborted();
      await reconcileSessionSettingsBeforePublish({
        daemonRoot: this.config.getTargetDir(),
        config,
        settings,
        workspaceSessionCache: this.workspaceSessionCache,
        settingsSnapshot: options.settingsSnapshot,
        configProviderRevision: options.configProviderRevision,
        deferWorkspaceActivation: options.deferWorkspaceActivation === true,
        signal: options.signal,
        getProviderReloadRevision: () => this.modelProviderReloadRevision,
        getGeneratedUiReloadRevision: () => this.generatedUiReloadRevision,
        syncHostBaseUrlLayers: () =>
          baseUrlLayers.syncHostConfig(this, config, settings.merged),
        ensureAuthenticated: () => this.ensureAuthenticated(config, settings),
      });
      const postConfigSettings = await reconcileSessionHooksBeforePublish({
        config,
        settings,
        workspaceSessionCache: this.workspaceSessionCache,
        settingsSnapshot: options.settingsSnapshot,
        currentHooksReloadRevision: this.hooksReloadRevision,
        getModelPreferencesReloadRevision: () =>
          this.modelPreferencesReloadRevision,
      });
      const sessionModel =
        config.getSessionRestoreRuntime?.()?.recording?.sessionModel;
      if (
        sessionModel?.reasoningEffort !== undefined &&
        restoredSessionModelMatches(config, sessionModel)
      ) {
        session.restoreSessionReasoningSelection(sessionModel.reasoningEffort);
      }
      options.beforeSessionPublish?.();
      options.primeSession?.(session);
      if (options.deferWorkspaceActivation !== true) {
        config.hydrateSessionRestoreFileHistory?.();
      }
      // Pin the workflow gate synchronously adjacent to publication. A write
      // that lands while `registerCreateSubSessionTool` is suspended finds
      // the session in neither the construction-time view nor the ext
      // handler's live-session loop (it is not in `this.sessions` yet), so
      // the recorded override must be applied here; from `sessions.set`
      // onward concurrent writes reach the session through that loop. No
      // await sits between the pin and the publication, so no write can land
      // in between.
      if (this.sessionWorkflowEnabledOverride !== undefined) {
        config.setSessionWorkflowEnabledProvider?.(
          () => this.sessionWorkflowEnabledOverride === true,
        );
      }
      postConfigSettings.applyModelPreferences((model) =>
        session.reloadWorkspaceModelPreferences(model),
      );
      this.assertHostedSessionIdAvailable(sessionId);
      this.sessions.set(sessionId, session);
      if (this.childHeapProbe) bindShellSession(config, sessionId);
      this.standbyWatcherLifecycle?.armSessionIfSettled(config);
      session.bindWorkflowModeUpdates?.(
        () =>
          this.buildConfigOptions(config, session.getDefaultReasoningConfig()),
        () => this.sessions.get(sessionId) === session,
      );
      this.registerHostedSession(sessionId, config, settings);
      // Track the file-derived mode, not a mode restored from the transcript.
      // An unchanged settings reload must not overwrite session-local state.
      this.sessionApprovalModeConverged.set(
        sessionId,
        options.fileDerivedApprovalMode ?? config.getApprovalMode(),
      );
      published = true;
      // The Session set itself is part of the snapshot: publish so the daemon
      // learns about this Session from a report rather than inferring it.
      this.activeWorkReporter?.notifyChanged();
      this.initializingConfigs.delete(config);
      this.initializingHookConfigs.delete(config);
      if (options.enableLiveScreenContext) {
        await session.enableLiveScreenContext();
      }

      if (
        options.deferWorkspaceActivation !== true &&
        sessionData?.fileHistorySnapshots?.length
      ) {
        config
          .getFileHistoryService()
          .restoreFromSnapshots(sessionData.fileHistorySnapshots);
      }

      if (sessionData?.conversation.messages) {
        config
          .getChatRecordingService()
          ?.rebuildTurnBoundaries(sessionData.conversation.messages);
      }

      // An agent session belongs in the ordinary session list, so it has to be
      // legible there. Left alone its display name would be the first prompt —
      // a turn envelope, which is machine text no one asked to read. Write the
      // agent's own name instead, once, and only when nothing has named this
      // session already: a person's `/rename` outranks us, and so does the
      // title a previous attach wrote, which is why an attach does not repeat
      // this. `auto` rather than `manual` keeps `/rename` free to replace it.
      // Guarded like `getWarnings`, `getSessionId` and `getFailedMcpServerNames`
      // above: this layer is handed Config-shaped objects that are not always a
      // full Config — derived configs, shims and test doubles among them — and
      // an unguarded call turns a missing method into a failed session
      // creation rather than a session with no agent title.
      const agentSessionTitle =
        typeof config.getWorkspaceAgentName === 'function'
          ? config.getWorkspaceAgentName()
          : undefined;
      if (agentSessionTitle) {
        const recording = config.getChatRecordingService();
        if (recording && !recording.getCurrentCustomTitle()) {
          await recording.recordCustomTitle(agentSessionTitle, 'auto', {
            explicitRename: false,
          });
        }
      }

      if (options.deferWorkspaceActivation !== true) {
        await replaySessionHistory();
      }

      if (options.deferWorkspaceActivation !== true) {
        await options.beforeStartPostReplayServices?.(session);
      }

      // Install Mods AFTER history replay so they do not hear historical messages
      if (options.deferWorkspaceActivation !== true) {
        session.installMods();
      }

      if (options.deferWorkspaceActivation !== true) {
        config.finalizeSessionRestore?.();
      }

      // After replay and resume-state restoration so a durable cron fire can't
      // interleave with either.
      if (this.conversationsRuntimeProvenance) {
        // A Conversations session never fires an unbound durable task; the
        // daemon keepalive commits exactly one controller binding through the
        // cross-process task-file transaction first.
        config
          .getCronScheduler()
          .setSkipDurableFire((job) => job.boundSessionId === undefined);
      }
      session.startCronScheduler();

      deferBehindFirstTurnGate(
        config,
        () => setTimeout(() => void session.sendAvailableCommandsUpdate(), 0),
        () => void session.sendAvailableCommandsUpdate(),
      );
      return session;
    } catch (error) {
      if (!published) {
        try {
          session.dispose();
        } catch (disposeError) {
          debugLogger.warn(
            `Failed to dispose unpublished session ${sessionId}: ${disposeError instanceof Error ? disposeError.message : String(disposeError)}`,
          );
        }
        throw error;
      }
      try {
        await this.discardStoredSessionIfCurrent(sessionId, session, {
          shutdownConfig: false,
        });
      } catch (cleanupError) {
        await this.removeStoredSessionEntry(
          sessionId,
          session,
          [cleanupError],
          { shutdownConfig: false },
        );
      }
      throw error;
    }
  }

  private buildAvailableModels(config: Config): NewSessionResponse['models'] {
    const rawCurrentModelId = (
      config.getModel() ||
      this.config.getModel() ||
      ''
    ).trim();
    const currentAuthType = config.getAuthType();
    const modelOptions = this.buildSelectableModelOptions(config);

    const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
    const currentModelId = getCurrentAcpModelId(
      modelOptions,
      activeRuntimeSnapshot?.id ?? rawCurrentModelId,
      activeRuntimeSnapshot?.authType ?? currentAuthType,
      activeRuntimeSnapshot
        ? undefined
        : config.getCurrentModelRegistryBaseUrl?.(),
    );

    const currentBaseUrl = config.getContentGeneratorConfig?.()?.baseUrl;
    const mappedAvailableModels = filterModelEntriesForDisplay(
      modelOptions,
    ).map(({ model, modelId }) => ({
      modelId,
      name: model.label,
      description: model.description ?? null,
      _meta: {
        channelKey: catalogChannelKey(config, model),
        contextLimit:
          model.contextWindowSize ??
          tokenLimit(model.id, 'input', { baseUrl: model.baseUrl }),
        authType: model.authType,
        baseModelId: model.id,
        ...(model.modalities !== undefined
          ? { modalities: model.modalities }
          : {}),
        ...baseUrlLayers.meta(model, modelId, currentModelId, currentBaseUrl),
        ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
        isRuntime: model.isRuntimeModel === true,
      },
    }));

    return {
      currentModelId,
      availableModels: mappedAvailableModels,
    };
  }

  private buildModesData(config: Config): SessionModeState {
    const currentApprovalMode = config.getApprovalMode();

    const availableModes = APPROVAL_MODES.map((mode) => ({
      id: mode as ApprovalModeValue,
      name: APPROVAL_MODE_INFO[mode].name,
      description: APPROVAL_MODE_INFO[mode].description,
    }));

    return {
      currentModeId: currentApprovalMode as ApprovalModeValue,
      ...(currentApprovalMode === ApprovalMode.PLAN
        ? {
            _meta: {
              planExecutionMode:
                config.getPlanExecutionMode?.() ?? config.getPrePlanMode?.(),
            },
          }
        : {}),
      availableModes,
    };
  }

  private buildConfigOptions(
    config: Config,
    defaultReasoning: ContentGeneratorConfig['reasoning'],
  ): Array<Extract<SessionConfigOption, { type: 'select' }>> {
    const currentApprovalMode = config.getApprovalMode();
    const modelOptions = this.buildSelectableModelOptions(config);
    const rawCurrentModelId = (config.getModel() || '').trim();
    const currentAuthType = config.getAuthType?.();

    const activeRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
    const currentModelId = getCurrentAcpModelId(
      modelOptions,
      activeRuntimeSnapshot?.id ?? rawCurrentModelId,
      activeRuntimeSnapshot?.authType ?? currentAuthType,
      activeRuntimeSnapshot
        ? undefined
        : config.getCurrentModelRegistryBaseUrl?.(),
    );

    const modeOptions = APPROVAL_MODES.map((mode) => ({
      value: mode,
      name: APPROVAL_MODE_INFO[mode].name,
      description: APPROVAL_MODE_INFO[mode].description,
    }));

    const modeConfigOption: SessionConfigOption = {
      id: 'mode',
      name: 'Mode',
      description: 'Session permission mode',
      category: 'mode',
      type: 'select' as const,
      currentValue: currentApprovalMode,
      options: modeOptions,
    };

    const configModelOptions = filterModelEntriesForDisplay(modelOptions).map(
      ({ model, modelId }) => ({
        value: modelId,
        name: model.label,
        description: model.description ?? '',
        _meta: { channelKey: catalogChannelKey(config, model) },
      }),
    );

    const modelConfigOption: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      description: 'AI model to use',
      category: 'model',
      type: 'select' as const,
      currentValue: currentModelId,
      options: configModelOptions,
    };

    const baseOptions = [modeConfigOption, modelConfigOption];
    if (config.isWorkflowModeSupported?.()) {
      const { requested, available, effective, reason } =
        config.getWorkflowMode();
      baseOptions.push({
        id: 'workflow_mode',
        name: 'Workflow mode',
        description: 'Prefer Workflow orchestration for this session',
        type: 'select',
        currentValue: requested ? 'on' : 'off',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
        _meta: {
          'qwen.workflowMode': {
            available,
            effective,
            ...(reason ? { reason } : {}),
          },
        },
      });
    }

    const modelReasoning = this.getModelReasoningConfiguration(
      config,
      currentModelId,
    );

    const generation = config.getContentGeneratorConfig?.();
    const reasoningModel = getRequestModel(generation ?? {}, rawCurrentModelId);
    const thinkingMandatory =
      reasoningModel === (generation?.model ?? rawCurrentModelId) &&
      generation?.thinkingMandatory === true;
    const resolved = generation && resolveReasoningForModel(config, generation);
    const deepSeekState =
      generation && getDeepSeekReasoningState(generation, resolved);
    if (
      activeRuntimeSnapshot ||
      (currentModelId.startsWith(ACP_ROUTE_ID_PREFIX) &&
        currentAuthType !== AuthType.QWEN_SUBSCRIPTION &&
        !modelReasoning?.profile &&
        !(generation && hasGenericEffortMapping(generation, resolved)) &&
        !deepSeekState &&
        !hasTieredManifestReasoning(reasoningModel)) ||
      !isReasoningSelectionSupported(
        reasoningModel,
        REASONING_EFFORT_DEFAULT,
        false,
        modelReasoning,
      )
    ) {
      return baseOptions;
    }

    if (!generation) {
      return baseOptions;
    }
    const currentModelEffort = getReasoningEffortForDisplay(config);
    const reasoningOverride = config.getReasoningEffortOverride?.();
    const reasoningOverrideValue = reasoningOverride
      ? generation[reasoningOverride.source]?.[reasoningOverride.field]
      : undefined;
    const normalizedEffortOverride =
      reasoningOverride?.field === 'reasoning_effort' &&
      typeof reasoningOverrideValue === 'string'
        ? reasoningOverrideValue === 'minimal'
          ? 'low'
          : REASONING_EFFORT_TIERS.find(
              (effort) => effort === reasoningOverrideValue,
            )
        : undefined;
    const normalizedBudgetOverride =
      reasoningOverride?.field === 'thinking_budget' &&
      typeof reasoningOverrideValue === 'number' &&
      Number.isFinite(reasoningOverrideValue) &&
      reasoningOverrideValue >= 0 &&
      reasoningOverrideValue <= 262_144
        ? reasoningOverrideValue <= 4_096
          ? 'low'
          : reasoningOverrideValue <= 16_384
            ? 'medium'
            : 'xhigh'
        : undefined;
    const normalizedOverrideEffort =
      normalizedEffortOverride ?? normalizedBudgetOverride;
    const overrideDisablesReasoning =
      (reasoningOverride?.field === 'enable_thinking' &&
        reasoningOverrideValue === false) ||
      (reasoningOverride?.field === 'reasoning_effort' &&
        reasoningOverrideValue === REASONING_EFFORT_NONE);
    const gptOverride = getGptReasoningOverrideState(
      generation,
      modelReasoning,
      config,
    );
    if (
      modelReasoning?.profile &&
      gptOverride?.enabled &&
      gptOverride.useDefaultEffort
    ) {
      return baseOptions;
    }
    const gptEnableOverride =
      generation.reasoning === false
        ? getGptReasoningOverrideState(
            { ...generation, reasoning: undefined },
            modelReasoning,
            config,
          )
        : gptOverride;
    const mandatoryUsesDefaultEffort =
      thinkingMandatory &&
      (overrideDisablesReasoning ||
        (generation.reasoning === false &&
          reasoningOverride?.field === 'reasoning_effort'));
    const effectiveModelEffort =
      modelReasoning && !modelReasoning.toggleOnly
        ? mandatoryUsesDefaultEffort || gptOverride?.useDefaultEffort
          ? modelReasoning.defaultEffort
          : normalizedOverrideEffort
            ? (modelReasoning.efforts?.find(
                (effort) => effort === normalizedOverrideEffort,
              ) ?? modelReasoning.defaultEffort)
            : (gptOverride?.effort ?? currentModelEffort)
        : currentModelEffort;
    const reasoningEnabled =
      generation.reasoning === undefined &&
      !reasoningOverride &&
      gptOverride?.enabled === undefined
        ? undefined
        : generation.reasoning !== false &&
          (!reasoningOverride || !overrideDisablesReasoning) &&
          gptOverride?.enabled !== false;
    const canDisableReasoning = !thinkingMandatory;
    const reasoningEffortConfigOption: SessionConfigOption = (modelReasoning
      ? buildModelReasoningConfigOption(
          reasoningModel,
          {
            enabled: reasoningEnabled,
            effort: effectiveModelEffort,
            ...deepSeekState,
            ...getDeclaredEffortState(
              generation,
              resolved,
              defaultReasoning === false,
            ),
            ...(gptEnableOverride?.blocksTierChange
              ? gptEnableOverride.enabled && defaultReasoning !== false
                ? { enableValue: REASONING_EFFORT_DEFAULT }
                : { canEnable: false }
              : {}),
            thinkingMandatory,
          },
          modelReasoning,
          getThinkingStrengthForConfig(config),
        )
      : undefined) ?? {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      description: 'How hard reasoning-capable models should think',
      category: 'thought_level',
      type: 'select' as const,
      currentValue:
        generation.reasoning === false && canDisableReasoning
          ? REASONING_EFFORT_NONE
          : (currentModelEffort ?? REASONING_EFFORT_DEFAULT),
      options: [
        ...(canDisableReasoning
          ? [
              {
                value: REASONING_EFFORT_NONE,
                name: 'Thinking off',
                description: 'Disable thinking for this session',
              },
            ]
          : []),
        {
          value: REASONING_EFFORT_DEFAULT,
          name: 'Default',
          description: 'Use the model or provider default',
        },
        ...REASONING_EFFORT_TIERS.map((effort) => ({
          value: effort,
          name: REASONING_EFFORT_NAMES[effort],
          description:
            'Providers map or clamp the requested tier for the active model',
        })),
      ],
    };

    return [...baseOptions, reasoningEffortConfigOption];
  }

  private getModelReasoningConfiguration(
    config: Config,
    currentAcpModelId?: string,
  ): ModelReasoningConfiguration | undefined {
    if (config.getActiveRuntimeModelSnapshot?.()) {
      return undefined;
    }
    const completeModelId =
      currentAcpModelId ??
      getCurrentAcpModelId(
        this.buildSelectableModelOptions(config),
        (config.getModel() || '').trim(),
        config.getAuthType?.(),
        config.getCurrentModelRegistryBaseUrl?.(),
      );
    const reasoning = getConfiguredModelReasoning(config);
    const generation = config.getContentGeneratorConfig?.();
    const deepSeekState =
      generation &&
      getDeepSeekReasoningState(
        generation,
        resolveReasoningForModel(config, generation),
      );
    if (
      completeModelId.startsWith(ACP_ROUTE_ID_PREFIX) &&
      !reasoning?.profile &&
      !deepSeekState
    ) {
      // Keep an already-resolved declaration; the new tiered Qwen families
      // fall back to their manifest only when nothing resolved, so routed
      // selectors neither hide the controls nor replace a declaration.
      if (reasoning) return reasoning;
      const wireModel = getRequestModel(generation ?? {});
      return hasTieredManifestReasoning(wireModel)
        ? getModelConfiguration(wireModel)?.reasoning
        : undefined;
    }
    return reasoning;
  }

  private buildSelectableModelOptions(config: Config) {
    const currentAuthType = config.getAuthType();
    const discovered = config.getSubscriptionModelIds?.();
    return buildAcpModelOptions(
      config
        .getAllConfiguredModels()
        .filter(
          (model) =>
            (model.authType !== AuthType.QWEN_OAUTH ||
              currentAuthType === AuthType.QWEN_OAUTH) &&
            (model.authType !== AuthType.QWEN_SUBSCRIPTION ||
              !discovered ||
              discovered.includes(model.id)),
        ),
    );
  }
}

function catalogChannelKey(
  config: Config,
  model: ReturnType<Config['getAllConfiguredModels']>[number],
) {
  return modelChannelKeyForCatalogModel(
    model,
    model.isRuntimeModel ? config.getActiveRuntimeModelSnapshot?.() : undefined,
  );
}

function diffSettingsKeys(
  oldMerged: Record<string, unknown>,
  newMerged: Record<string, unknown>,
): Set<string> {
  const changed = new Set<string>();
  const allKeys = new Set([
    ...Object.keys(oldMerged),
    ...Object.keys(newMerged),
  ]);
  for (const key of allKeys) {
    if (JSON.stringify(oldMerged[key]) !== JSON.stringify(newMerged[key])) {
      changed.add(key);
    }
  }
  return changed;
}
