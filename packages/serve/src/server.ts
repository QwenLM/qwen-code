/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  applyServeSandboxWsRoutes,
  installServeExecutionSandboxMiddleware,
} from './execution-sandbox/guards.js';
import express from 'express';
import { registerWorkspaceRuntimeStopRoutes } from './routes/workspace-runtime-stop.js';
import type { Application } from 'express';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { A2A_AGENT_CARD_PATH } from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-path.js';
import {
  createLazyVoiceWsConnectionHandler,
  createLazyWorkspaceSkillsStatusProvider,
  mountHostedHarnessRoutes,
  mountLazyMemoryImportRoutes,
  mountLazyRemoteAccessRoutes,
  mountLazyRoutes,
  mountLazyVoiceRoutes,
  mountLazyWorkspaceExtensionRoutes,
} from './server/lazy-route.js';
import type { mountHostedHarnessSubsystem as MountHostedHarnessSubsystemFn } from './hosted-harness-mount.js';
import type { DaemonStatusProvider } from '@qwen-code/acp-bridge';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { supportsLocalExtensionTurnStore } from '@qwen-code/qwen-code-core/extension/turn-readers.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { WebTerminalRegistry } from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import type { DaemonLogger } from './daemon-logger.js';
import type { DaemonTrustPolicySnapshot } from './support/config/daemon-trust-policy.js';
import { resolveDaemonExportChannel } from '@qwen-code/settings/config/acp-channel-fallback.js';
import type {
  DaemonMetricsBucket,
  DaemonSlowRouteSummary,
  DaemonPerfSnapshot,
  DaemonStartupSnapshot,
  DaemonTurnTimingSummary,
} from './daemon-status.js';
import { resolveSseAdmissionCaps } from './daemon-status.js';
import { getSseOccupancy } from './sse-occupancy.js';
import type {
  ChannelWorkerSnapshot,
  ChannelWorkerSupervisor,
} from './channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from './channel-restore-failures.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerSetResult,
  ChannelWorkerStopResult,
} from './channel-worker-manager.js';
import {
  allowOriginCors,
  bearerAuth,
  createMutationGate,
  findNonLoopbackHttpOrigin,
  hostAllowlist,
  isTrustedLoopbackMode,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import { gzipJsonResponses } from './gzip-response.js';
import { isLoopbackBind } from './loopback-binds.js';
import {
  PrimaryOriginApprovalManager,
  type RejectedOriginTracker,
} from './primary-origin-approval.js';
import {
  CredentialStore,
  listenerIdentityOf,
  LocalControlService,
} from './local-control/index.js';
import { registerWorkspaceLocalControlRoutes } from './routes/workspace-local-control.js';
import {
  mountAuthGateAndHealth,
  mountPreAuthHealthRoute,
  registerRemoteOAuthSessionRoutes,
  type RemoteOAuthRuntime,
} from './server/auth-mount.js';
import type {
  DeviceFlowProvider,
  DeviceFlowRegistry,
} from './auth/device-flow.js';
import { createServerSameHostBridgeOptions } from './same-host-bridge-options.js';
import { createDaemonStatusProvider } from './daemon-status-provider.js';
import { createWorkspaceProvidersStatusProvider } from './workspace-providers-status.js';
import {
  mountAcpHttp,
  type AcpHttpHandle,
  type ExtraWsRoute,
} from './acp-http/index.js';
import { createLiveWorkspaceDelegate } from './live-workspace-delegate.js';
import { createTerminalWsHandler } from './routes/terminal.js';
import { registerSshWorkspaceBoundary } from './routes/ssh-workspace.js';
import {
  sshCommand,
  quoteSshArgument,
} from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
} from './acp-http/client-mcp-sender-registry.js';
import { CdpTunnelRegistry } from './cdp-tunnel/cdp-tunnel-registry.js';
import {
  canonicalizeWorkspace,
  createAcpSessionBridge,
  createSpawnChannelFactory,
  defaultSpawnChannelFactory,
  MAX_SESSION_RESTORE_TIMEOUT_MS,
  resolveSessionRestoreTimeoutMs,
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import {
  type ServeAuthProviderInstallRequest,
  type ServeAuthProviderInstallResult,
  type ServeChannelSelection,
  type ChannelWebhookConfigSource,
  type ServeModelProviderRuntimeSyncResult,
  type ServeOptions,
} from './types.js';
import { acpChildExtraArgs } from './acp-child-extra-args.js';
import {
  mountWebShellAssets,
  mountWebShellSpaFallback,
} from './web-shell-static.js';
import {
  forwardManagedAcpUpgrade,
  forwardManagedTerminalUpgrade,
  isManagedAcpUpgradePath,
  isManagedAcpUpgradeRequest,
  isManagedTerminalUpgradePath,
  mountManagedLocalWeb,
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import { mountManagedLocalForkRoutes } from './managed-local-fork.js';
import { mountManagedLocalDiagnostics } from './managed-local-diagnostics.js';
import { mountManagedLocalTelemetry } from './managed-local-telemetry.js';
import {
  mountWorkspaceMemoryRoutes,
  mountWorkspaceQualifiedMemoryRoutes,
} from './workspace-memory.js';
import {
  mountWorkspaceMemoryRememberRoutes,
  mountWorkspaceQualifiedMemoryRememberRoutes,
  WorkspaceRememberTaskLane,
} from './workspace-remember.js';
import { registerDaemonControlRoutes } from './daemon-maintenance.js';
import {
  ModelRouteHealthTracker,
  type ConfiguredProviderHealthTarget,
} from './model-route-health.js';
import {
  collectConfiguredProviderHealthTargetsFromSettings,
  registerDaemonModelHealthRoutes,
} from './routes/daemon-model-health.js';
import type { DaemonInbox } from './inbox/collector.js';
import type { InboxAgentAdapters } from './inbox/daemon-agent.js';
import { mountDaemonInboxAgent } from './server/daemon-inbox-agent.js';
import {
  createInboxRuntimeExecutorDeps,
  resolveInboxAuditFilePath,
} from './inbox/runtime-adapter.js';
import {
  createRestrictedModelSettingsReader,
  restrictedModelFingerprint,
} from './inbox/restricted-runtime.js';
import { registerInboxAgentRoutes } from './routes/inbox-agent.js';
import { registerAutofixPrSessionStartRoutes } from './routes/autofix-pr-session-start.js';
import type { PrRepairModelRouter } from './server/pr-repair-model-router.js';
import { createHealthRoutes } from './routes/health.js';
import { registerWorkspaceAuthRoutes } from './routes/workspace-auth.js';
import { registerWorkspaceSubscriptionRoutes } from './routes/workspace-subscription.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import {
  registerWorkspaceFileReadRoutes,
  registerWorkspaceQualifiedFileReadRoutes,
} from './routes/workspace-file-read.js';
import {
  createUploadConcurrencyGate,
  registerWorkspaceFileWriteRoutes,
  registerWorkspaceFileUploadRoutes,
  registerWorkspaceQualifiedFileWriteRoutes,
  registerWorkspaceQualifiedFileUploadRoutes,
} from './routes/workspace-file-write.js';
import {
  registerWorkspaceQualifiedTrustRoutes,
  registerWorkspaceTrustRoutes,
} from './routes/workspace-trust.js';
import { registerPermissionRoutes } from './routes/permission.js';
import { registerSessionRoutes } from './routes/session.js';
import { registerPortableSessionRoutes } from './session-portability/routes.js';
import type { SessionPortabilityPolicy } from './session-portability/bundle.js';
import { registerSessionSupervisorRoutes } from './routes/session-supervisor.js';
import { createSupervisorScope } from './supervisor/scope.js';
import {
  resolveRuntimeWorktreeRootSetting,
  resolveWorkspaceWorktreeRootSetting,
  tryReadRuntimeWorktreeRoot,
} from './server/worktree-root.js';
import { registerSessionCatalogRoutes } from './routes/session-catalog.js';
import { registerSessionPrBackfillRoutes } from './routes/session-pr-backfill.js';
import { registerSessionPrBindingsRoutes } from './routes/session-pr-bindings.js';
import { registerSessionPostedCommentsRoutes } from './routes/session-posted-comments.js';
import { registerStandaloneSessionRoutes } from './routes/standalone-sessions.js';
import {
  createRequestedSessionIdAdmission,
  requestedSessionIdPersistenceExists,
  type RequestedSessionIdAdmission,
} from './session-id-admission.js';
import { sessionAttachmentsRoots } from './session-attachments-root.js';
import {
  createPairedExecutionEngines,
  type ManagedExecutionEngine,
} from './session-execution-engine-selector.js';
import {
  registerScheduledTaskDelivery,
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
} from './routes/scheduled-tasks.js';
import { mountScheduledTaskWebhookTriggerRoutes } from './server-scheduled-task-webhooks.js';
import { reconcileScheduledTaskWebhooks } from './scheduled-task-webhooks.js';
import { registerChannelNotifyRoutes } from './routes/channel-notify.js';
import {
  registerGoalsRoutes,
  registerWorkspaceQualifiedGoalsRoutes,
} from './routes/goals.js';
import { PromptLinkStore } from './prompt-link-store.js';
import { registerPromptLinksRoutes } from './routes/prompt-links.js';
import { registerWorkspaceAgentRoutes } from './routes/workspace-agents.js';
import { registerSessionAgentSquadRoutes } from './routes/session-agent-squads.js';
import {
  registerSessionAgentRoutes,
  registerSessionAgentSendRoute,
} from './routes/session-agents.js';
import {
  normalizeAgentChainLimit,
  normalizeAgentTokenBudget,
} from '@qwen-code/qwen-code-core/agents/session-agents/chain.js';
import {
  collectBoundSessionIds,
  startScheduledTaskKeepalive,
  rehydrateScheduledTaskSessions,
  type KeepaliveSessionResumeRequest,
} from './scheduled-task-keepalive.js';
import {
  startWorktreeRetention,
  type WorktreeRetentionController,
} from './server/worktree-retention.js';
import { createRetentionStopTracker } from './server/retention-stop-tracker.js';
import {
  registerWorkspaceDiagnosticStatusRoutes,
  registerWorkspaceQualifiedDiagnosticStatusRoutes,
  registerWorkspaceQualifiedStatusRoutes,
  registerWorkspaceStatusRoutes,
} from './routes/workspace-status.js';
import {
  registerWorkspaceQualifiedRuntimeRoutes,
  registerWorkspaceRuntimeRoutes,
  type StandbyPrimaryReadinessProvider,
} from './routes/workspace-runtime.js';
import {
  registerStandbyControlRoutes,
  type PendingDirectBindRequest,
  type StandbyBindStateReader,
} from './routes/standby-control.js';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import {
  createDaemonWorkspaceService,
  type DaemonWorkspaceService,
  type DaemonWorkspaceServiceDeps,
} from './workspace-service/index.js';
import { registerCapabilitiesRoutes } from './routes/capabilities.js';
import {
  canDiagnoseCodex,
  registerCodexDiagnostics,
} from './routes/codex-diagnostics.js';
import { createAgentCollaborationSettingsReader } from './server/agent-collaboration-settings.js';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_WORK_URL_ENV,
  HOSTED_PACKAGE_PREPARATION_PREFIX,
  HOSTED_SESSION_IMPORT_PREFIX,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { validateHostedHarnessProfile } from './hosted-harness-profile.js';
import {
  registerWorkspacePermissionsRoutes,
  registerWorkspaceQualifiedPermissionsRoutes,
} from './routes/workspace-permissions.js';
import { registerWorkspaceInputHistoryRoutes } from './routes/workspace-input-history.js';
import {
  readEffectiveSessionWorkflow,
  registerWorkspaceQualifiedSettingsRoutes,
  registerWorkspaceSettingsRoutes,
  withSessionWorkflowWriteLock,
} from './routes/workspace-settings.js';
import { registerWorkspaceDirectoriesRoutes } from './routes/workspace-directories.js';
import { registerWorkspaceHooksRoutes } from './routes/workspace-hooks.js';
import { createSettingsBroadcaster } from './settings-broadcast.js';
import { registerUserLanguageRoutes } from './routes/user-language.js';
import {
  getActiveSseCount,
  registerSseEventsRoutes,
} from './routes/sse-events.js';
import type { WorkspaceVoiceRouteDeps } from './routes/workspace-voice.js';
import { registerWorkspaceModelsRoutes } from './routes/workspace-models.js';
import { registerWorkspaceModelPreferencesRoutes } from './routes/workspace-model-preferences.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import {
  createRateLimiter,
  setRateLimiter,
  type RateLimiterInstance,
} from './rate-limit.js';
import { resolveAcpHttpEnabled } from './acp-http-enabled.js';
import { VirtualSubagentSessions } from './virtual-subagent-sessions.js';
import {
  createTotalSessionAdmissionController,
  type TotalSessionAdmissionSnapshot,
} from './total-session-admission.js';
import {
  createServeHealthMonitors,
  type ServeHealthMonitorDeps,
} from './server/health-monitors.js';
import {
  sendBridgeError as sendBridgeErrorResponse,
  sendPermissionVoteError as sendPermissionVoteErrorResponse,
  type SendBridgeError,
} from './server/error-response.js';
import { resolveBridgeFsFactory } from './server/fs-factory.js';
import { readSshWorkspace } from './support/serve/ssh-workspace-store.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
  parseClientIdHeader,
  safeBody,
} from './server/request-helpers.js';
import {
  daemonInboundTraceIdCaptureMiddleware,
  daemonTelemetryMiddleware,
  resolveDaemonTelemetryRoute,
} from './server/telemetry.js';
import {
  installInFlightTrackingMiddleware,
  type DaemonInFlightTracker,
} from './server/in-flight-tracker.js';
import { installAccessLogMiddleware } from './server/access-log.js';
import { setupDeviceFlowRegistry } from './server/device-flow-registry.js';
import {
  installFinalErrorHandler,
  installJsonBodyParser,
} from './server/error-handlers.js';
import { installRateLimiter } from './server/rate-limiter-setup.js';
import { createServeFeatures } from './server/serve-features.js';
import {
  deleteDaemonSessionIfOrphan,
  SessionArchiveCoordinator,
} from './server/session-archive.js';
import { restoreSessionCore } from './server/session-restore.js';
import {
  installSelfOriginStripMiddleware,
  installRemoteSelfOriginMiddleware,
} from './server/self-origin.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceSessionOwnerIndex,
  getActiveWorkspaceRuntime,
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
  type WorkspaceRuntimeEnvMetadata,
} from './workspace-registry.js';
import { supportsWorkspaceRuntimeLifecycle } from './workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumers,
} from './workspace-runtime-storage.js';
import {
  isScratchRootCompatible,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from './managed-scratch-workspace.js';
import {
  createDaemonTelemetryWorkspaceResolver,
  requireTrustedWorkspaceRuntime,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
} from './workspace-route-runtime.js';
import {
  registerWorkspaceLifecycleRoutes,
  registerWorkspaceQualifiedLifecycleRoutes,
} from './routes/workspace-lifecycle.js';
import { resolveMaxRegisteredWorkspaces } from './workspace-inputs.js';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementHandle,
  type WorkspaceRuntimeRemovalController,
} from './routes/workspace-management.js';
import { isNativeDirectoryPickerAvailable } from './native-directory-picker.js';
import { isGitAvailable } from './git-availability.js';
import { createWorkspaceGitCloner } from './workspace-git-clone.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from './local-path-open.js';
import type { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import {
  createHistoryResolver,
  type HistoryScope,
} from './persisted-workspace-history.js';
import {
  registerWorkspaceGitRoutes,
  registerWorkspaceQualifiedGitRoutes,
} from './routes/workspace-git.js';
import {
  registerWorkspaceGitDiffRoutes,
  registerWorkspaceQualifiedGitDiffRoutes,
} from './routes/workspace-git-diff.js';
import {
  registerWorkspaceGitLogRoutes,
  registerWorkspaceQualifiedGitLogRoutes,
} from './routes/workspace-git-log.js';
import {
  registerWorkspaceGitBranchRoutes,
  registerWorkspaceQualifiedGitBranchRoutes,
} from './routes/workspace-git-branches.js';
import {
  registerAutofixPrWatchesRoutes,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
  type ReadWatchEvidence,
} from './routes/autofix-pr-watches.js';
import {
  registerAutofixPrFleetRoutes,
  type AutofixPrFleetAuditRouteHooks,
} from './routes/autofix-pr-fleet.js';
import { registerPrWatchDiagnosticsRoutes } from './routes/pr-watch-diagnostics.js';
import type { AutofixConcurrencyGate } from './server/autofix-concurrency-gate.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './routes/workspace-git-worktrees.js';
import { registerWorkspaceLocalOpenRoutes } from './routes/workspace-local-open.js';
import { WorkspaceGitState } from './workspace-git-state.js';
import {
  createServeWorktreeStandbyPools,
  type WorktreeStandbyPoolManager,
} from './worktree-standby-pool.js';
import {
  registerWorkspaceMcpControlRoutes,
  registerWorkspaceQualifiedMcpControlRoutes,
} from './routes/workspace-mcp-control.js';
import { registerWorkspaceMcpConfigRoutes } from './routes/workspace-mcp-config.js';
import { registerWorkspaceRuntimeMcpRoutes } from './routes/workspace-runtime-mcp.js';
import { registerWorkspaceChannelControlRoutes } from './routes/workspace-channel-control.js';
import { registerWorkspaceChannelObservedContactRoutes } from './routes/workspace-channel-observed-contacts.js';
import type { ChannelManagementService } from './channel-management-service.js';
import {
  registerWorkspaceQualifiedToolsRoutes,
  registerWorkspaceToolsRoutes,
} from './routes/workspace-tools.js';
import { registerChannelWebhookRoutes } from './routes/channel-webhooks.js';
import {
  AGENT_HOST_RATE_LIMIT,
  registerAgentHostTransportRoutes,
} from './routes/agent-hosts.js';
import { registerAgentHostRuntimeRoutes } from './routes/agent-host-connection.js';
import type { DaemonLinkWorkspaces } from './routes/daemon-link.js';
import {
  registerAgentHostRelayRoutes,
  relayBaseUrl,
} from './agent-host-relay.js';
import type {
  ChannelDeliveryAccepted,
  ChannelDeliveryRequest,
} from './support/runtime/channel-delivery-ipc.js';
import type { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  parseChannelWebhookConfigLenient,
  type parseChannelWebhookConfig,
} from './support/commands/channel/config-utils.js';
import { loadChannelsConfig } from './support/commands/channel/runtime.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from './support/utils/stdioHelpers.js';
import {
  loadSettings,
  SettingScope,
  type GlobalSettingsLayersSnapshot,
} from '@qwen-code/settings/config/settings.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { getModelProvidersOwnerScope } from '@qwen-code/settings/config/modelProvidersScope.js';
import { registerLiveRoutes } from './routes/live.js';
import { registerLiveSetupRoutes } from './routes/live-setup.js';
import { LiveHostCoordinator } from './live/live-host-coordinator.js';
import { LiveHostInstaller } from './live/live-host-installer.js';
import { LiveSessionCoordinator } from './live/live-session-coordinator.js';
import { LiveSetupController } from './live/live-setup-controller.js';
import { LiveTaskService } from './live/live-task-service.js';
import { resolveLiveNativeHostEnabled } from './live/native-host-enabled.js';
import type { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import {
  conversationRootCompromisedError,
  conversationRuntimeUnavailableError,
} from './conversations/conversation-runtime-errors.js';
import { ConversationRuntimeManager } from './conversations/conversation-runtime-manager.js';
import { StandaloneSessionService } from './conversations/standalone-session-service.js';
import { StandaloneDeletionJournal } from './conversations/standalone-deletion-journal.js';
import { checkLegacyConversationRuntimeOwner } from './conversations/conversation-runtime-ownership.js';
import {
  assertLiveDiscoveryPublisher,
  getStableLiveDiscoveryBaseDir,
} from './live/discovery.js';
import {
  installServeAppLifecycle,
  type ServeAppLifecycleController,
} from './serve-app-lifecycle.js';
import {
  createGeneratedUiPolicyNotifier,
  mountGeneratedUiRoutes,
} from './server/lazy-generated-ui.js';
import {
  LiveProviderConfigError,
  readLiveVoiceConfiguration,
  resolveLiveProviderCredential,
  type LiveProviderCredential,
} from './live/provider-credentials.js';
import type {
  ChildHeapPolicy,
  ChildHeapPolicySnapshot,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  createIdleAcpReclamation,
  type IdleAcpReclaimer,
} from './idle-acp-reclamation.js';
import { readWorkspaceActivity } from './workspace-activity.js';
import { invalidateWorkspaceSessionListCache } from './server/session-list.js';

export {
  createDefaultFsAuditEmit,
  resolveBoundWorkspacesFromIdeEnv,
  resolveBridgeFsFactory,
} from './server/fs-factory.js';
export { PromptDeadlineExceededError } from './acp-session-bridge.js';
export { resolvePromptDeadlineMs } from './server/prompt-deadline.js';
export { detectFromLoopback } from './server/request-helpers.js';
export {
  InvalidCursorError,
  getWorkspaceSessionInfoForResponse,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
} from './server/session-list.js';
export type {
  ListWorkspaceSessionsOptions,
  ListWorkspaceSessionsReadOptions,
  ListWorkspaceSessionsResult,
  WorkspaceSessionInfoResult,
} from './server/session-list.js';
export { getActiveSseCount } from './routes/sse-events.js';

/**
 * Module-scoped once-per-process guard for the `createServeApp`
 * default-trust stderr warning. Without this, tests calling
 * `createServeApp` repeatedly would flood stderr with identical lines.
 */
let warnedDefaultTrust = false;

function loadServeChannelWebhookConfigs(
  sources: readonly ChannelWebhookConfigSource[],
): Record<string, { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }> {
  const parsed: Record<
    string,
    { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }
  > = {};

  for (const source of sources) {
    let channelsConfig: ReturnType<typeof loadChannelsConfig>;
    try {
      channelsConfig = loadChannelsConfig(source.workspaceCwd);
    } catch (error) {
      writeStderrLine(
        `[daemon] Skipping webhook config source ${JSON.stringify(source.workspaceCwd)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const selectedChannels = source.channelNames
      ? new Set(source.channelNames)
      : undefined;
    for (const [channelName, rawConfig] of Object.entries(channelsConfig)) {
      if (
        (selectedChannels && !selectedChannels.has(channelName)) ||
        typeof rawConfig !== 'object' ||
        rawConfig === null
      ) {
        continue;
      }
      let webhooks: ReturnType<typeof parseChannelWebhookConfig>;
      try {
        webhooks = parseChannelWebhookConfigLenient(
          channelName,
          rawConfig as Record<string, unknown>,
          (webhookSource, sourceError) => {
            const sourceMessage =
              sourceError instanceof Error
                ? sourceError.message
                : String(sourceError);
            writeStderrLine(
              `[daemon] Skipping malformed webhook source "${webhookSource}" for channel "${channelName}": ${sourceMessage}`,
            );
          },
          source.env,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderrLine(
          `[daemon] Skipping malformed webhook config for channel "${channelName}": ${message}`,
        );
        continue;
      }
      if (webhooks) {
        parsed[channelName] = { webhooks };
      }
    }
  }

  return parsed;
}

function describeRegistryPrimaryForConflict(
  registry: WorkspaceRegistry,
): string {
  return (
    `registry primary cwd=${JSON.stringify(registry.primary.workspaceCwd)}, ` +
    `workspaceId=${JSON.stringify(registry.primary.workspaceId)}`
  );
}

function getRuntimeEffectiveEnv(
  metadata: WorkspaceRuntimeEnvMetadata | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (!metadata || metadata.mode === 'parent-process') {
    return metadata?.effectiveEnv;
  }
  return metadata.effectiveEnv ?? {};
}

export interface ServeAppDeps extends ServeHealthMonitorDeps {
  sessionPortabilityPolicy?: SessionPortabilityPolicy;
  inboxAgentAdapters?: InboxAgentAdapters;
  managedLocalWeb?: ManagedLocalWebOptions;
  /** Preloaded hosted-harness mounter injected by `runQwenServe` when `profile === 'hosted-harness'`. */
  mountHostedHarnessSubsystem?: typeof MountHostedHarnessSubsystemFn;
  restartForUpdate?: (launcher: string) => Promise<void>;
  daemonUpdateManualOnlyInstructions?: (
    latestVersion: string,
  ) => readonly string[];
  /** Bridge instance; tests inject a fake. Defaults to a fresh real one. */
  bridge?: AcpSessionBridge;
  /** Optional worktree standby pool manager (tests/embeds may inject). */
  worktreeStandbyPools?: WorktreeStandbyPoolManager;
  /**
   * Pre-read global settings layers reused by restart-recovery config checks
   * so multi-workspace startup does not re-read user settings per workspace.
   */
  globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  executionSandbox?: ExecutionSandboxSettings;
  /**
   * Enables resident management of scheduled-task-owned sessions: a periodic
   * keepalive (so their schedulers aren't idle-reaped) and a boot-time
   * rehydration (so they re-arm after a restart). Opt-in — only the real
   * long-running daemon (`runQwenServe`) sets it. Tests and direct embeds
   * leave it off so `createServeApp` neither spawns sessions on boot nor holds
   * a heartbeat timer.
   */
  manageScheduledTaskSessions?: boolean;
  /** Optional startup backoff (ms) before the first worktree retention sweep. */
  worktreeRetentionInitialDelayMs?: number;
  /** Advertise current-session task binding only when every managed daemon
   * runtime installs the private cron-tool callback. */
  currentSessionSchedulingAvailable?: boolean;
  /**
   * Directory of the built Web Shell SPA (`index.html` + `assets/`). When
   * set (and `opts.serveWebShell !== false`), `createServeApp` mounts the
   * UI at the daemon root before `bearerAuth`. Production `runQwenServe`
   * resolves this via `resolveWebShellDir()` and injects it here; direct
   * embeds / tests opt in by passing a fixture dir, so the default
   * `createServeApp` (no injection) stays API-only and existing route tests
   * are unaffected.
   */
  webShellDir?: string;
  remoteOAuth?: RemoteOAuthRuntime;
  persistedAllowedOrigins?: readonly string[];
  policyAllowedOrigins?: readonly string[];
  rejectedTracker?: RejectedOriginTracker;
  persistAllowedOrigins?: (origins: readonly string[]) => Promise<void>;
  /**
   * Qwen Code version advertised to web/SDK clients. Production passes the
   * resolved CLI package version; tests/direct embeds may omit it.
   */
  qwenCodeVersion?: string;
  /**
   * Pre-canonicalized workspace path. When supplied, `createServeApp`
   * skips its own `canonicalizeWorkspace` call (which would issue a
   * redundant `realpathSync.native` syscall — idempotent, but a hot
   * boot-time stat we can avoid). `runQwenServe` passes this after
   * its own boot-time canonicalize so the value used by
   * `/capabilities`, the `POST /session` cwd fallback, and the
   * bridge are all the SAME canonical form. Callers that haven't
   * canonicalized yet (tests, direct embeds) omit this and
   * `createServeApp` falls back to canonicalizing `opts.workspace ??
   * process.cwd()` itself.
   */
  boundWorkspace?: string;
  /**
   * Workspace filesystem boundary factory. When supplied, file routes
   * pull a per-request `WorkspaceFileSystem` off it; when omitted,
   * `createServeApp` builds a strict default (`trusted: false`,
   * warn-once no-op `emit`) so an upstream refactor that forgets to
   * inject `fsFactory` never silently allows writes against an
   * untrusted workspace.
   */
  fsFactory?: WorkspaceFileSystemFactory;
  /**
   * Device-flow auth registry. Tests inject a fake; production callers
   * omit this and `createServeApp` constructs a default wired to the
   * shipped Qwen provider, the bridge's `publishWorkspaceEvent`,
   * and a stderr audit sink.
   */
  deviceFlowRegistry?: DeviceFlowRegistry;
  maxExtensionOperationHistory?: number;
  /**
   * Extra device-flow providers for tests / future extensions.
   * Production builds register only `QwenOAuthDeviceFlowProvider`;
   * passing extra entries here registers them in addition.
   */
  deviceFlowProviders?: DeviceFlowProvider[];
  /**
   * Installs an LLM auth provider by applying the same provider install plan
   * used by interactive `/auth`. Production `runQwenServe` injects a
   * settings-backed implementation; tests/direct embeds may omit it, in which
   * case the route reports `not_implemented`.
   */
  installAuthProvider?: (
    req: ServeAuthProviderInstallRequest,
    assertGenerationOpen?: () => void,
  ) => Promise<ServeAuthProviderInstallResult>;
  /**
   * Optional daemon logger. When provided, `sendBridgeError` routes
   * each 5xx error through `daemonLog.error(...)` (which tees to stderr +
   * the daemon log file). When omitted, falls back to existing
   * stderr-only behavior.
   */
  daemonLog?: DaemonLogger;
  startup?: DaemonStartupSnapshot;
  /** Advertise only when the injected channel controller enforces this limit. */
  maxChannelControlWorkspaces?: number;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  getChannelWorkerControl?: () => ChannelWorkerControlState;
  isChannelControlDraining?: () => boolean;
  isChannelControlInitializing?: () => boolean;
  /**
   * The workspaces another daemon can start sub-sessions in. Absent leaves
   * the daemon link routes unmounted.
   */
  subSessionWorkspaces?: DaemonLinkWorkspaces;
  setChannelWorkerSelection?: (
    selection: ServeChannelSelection,
  ) => Promise<ChannelWorkerSetResult>;
  stopChannelWorker?: () => Promise<ChannelWorkerStopResult>;
  enqueueChannelWebhookTask?: ChannelWorkerSupervisor['enqueueWebhookTask'];
  deliverChannelMessage?: (
    workspaceCwd: string,
    request: ChannelDeliveryRequest,
  ) => Promise<ChannelDeliveryAccepted>;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  channelWebhookConfigSources?: readonly ChannelWebhookConfigSource[];
  getChannelWebhookConfigSources?: () => readonly ChannelWebhookConfigSource[];
  getChannelWebhookConfigVersion?: () => number;
  registerChannelWebhookConfigRefresh?: (refresh: () => void) => void;
  /**
   * Stop and relaunch the daemon-managed channel worker so it re-reads
   * settings.json. Its presence mounts the compatibility reload route;
   * `channel_reload` is advertised only while the control state is enabled.
   */
  reloadChannelWorker?: () => Promise<ChannelWorkerSnapshot>;
  channelManagementService?: (
    runtime: WorkspaceRuntime,
  ) =>
    | ChannelManagementService
    | undefined
    | Promise<ChannelManagementService | undefined>;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  /** Rolling metrics series for the Daemon Status charts (oldest→newest). */
  getMetricsSeries?: () => DaemonMetricsBucket[];
  /** Process-global model route health tracker fed by all workspaces and provider pushes. */
  modelRouteHealthTracker?: ModelRouteHealthTracker;
  /** Optional override for resolving configured model `healthUrl` targets. */
  resolveConfiguredProviderHealthTargets?: () => ConfiguredProviderHealthTarget[];
  /** Top recent slow HTTP routes for overload diagnostics. */
  getSlowRoutes?: () => DaemonSlowRouteSummary[];
  /** Rolling turn critical-path timing summary across retained windows. */
  getTurnTiming?: () => DaemonTurnTimingSummary;
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  managedChildProcesses?: {
    registry: ProcessRegistry;
    policy: ChildHeapPolicy;
    ownsBridge?: (bridge: AcpSessionBridge) => boolean;
  };
  /**
   * Managed engine for the default Bridge when `experimentalPairedEngines`
   * pairs it. Without one, paired sessions run on Legacy and Managed owners
   * are refused on restore.
   */
  managedExecutionEngine?: ManagedExecutionEngine;
  /**
   * Sink fed one (durationMs, statusCode) per matched daemon HTTP request, so
   * the metrics ring can bucket request rate and latency for the charts.
   */
  recordDaemonRequest?: (
    durationMs: number,
    statusCode: number,
    route?: string,
  ) => void;
  /**
   * Optional lightweight tracker for active HTTP routes, sampled when
   * `daemon event loop stall detected` fires.
   */
  inFlightTracker?: DaemonInFlightTracker;
  workspace?: DaemonWorkspaceService;
  statusProvider?: DaemonStatusProvider;
  persistDisabledTools?: (
    workspace: string,
    toolName: string,
    enabled: boolean,
  ) => Promise<void>;
  persistDisabledSkills?: DaemonWorkspaceServiceDeps['persistDisabledSkills'];
  persistDisabledSkillsBatch?: DaemonWorkspaceServiceDeps['persistDisabledSkillsBatch'];
  persistUserSkillsActivation?: (
    workspace: string,
    skillNames: readonly string[],
    activation: import('./support/config/skill-settings.js').UserSkillActivation,
    assertGenerationOpen?: () => void,
  ) => Promise<
    import('./workspace-service/types.js').PersistUserSkillsActivationResult
  >;
  contextFilename?: string;
  persistSetting?: DaemonWorkspaceServiceDeps['persistSetting'];
  persistSettings?: (
    workspace: string,
    writes: import('./workspace-service/types.js').WorkspaceSettingsWrites,
    assertGenerationOpen?: () => void,
    snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<void>;
  /** Monotonic invalidation version bumped on daemon-wide settings/env changes. */
  getVoiceCacheVersion?: () => number;
  sessionArtifactsPersistenceAvailable?: boolean;
  /**
   * Test/embed override for the native directory picker probe. Production
   * evaluates `isNativeDirectoryPickerAvailable()`; tests pin this so the
   * capability wiring is assertable on headless hosts too.
   */
  nativeDirectoryPickerAvailable?: boolean;
  /**
   * Test/embed override for the local path open probe. Production evaluates
   * `isLocalPathOpenAvailable()`; tests pin this so the capability wiring is
   * assertable on headless hosts too.
   */
  localPathOpenAvailable?: boolean;
  /**
   * Test/embed override for the local terminal open probe. Production
   * evaluates `isLocalTerminalAvailable()`; tests pin this so the capability
   * wiring is assertable on headless hosts too.
   */
  localTerminalOpenAvailable?: boolean;
  gitWorkspaceCloneAvailable?: boolean;
  /**
   * Reverse tool channel (issue #5626, Phase 2). Shared sender registry that
   * bridges the daemon WS (per-connection `ClientMcpRegistrar`) and the ACP
   * child's `client_mcp/message` ext-method. `runQwenServe` constructs ONE and
   * passes the SAME instance here AND to its `createAcpSessionBridge` call (as
   * `clientMcpSender: registry.lookup`) so the bridge that answers the child
   * and the WS provider that registers senders agree. When omitted (the
   * standalone `createServeApp` path with no injected bridge), `createServeApp`
   * builds its own registry and wires it into the bridge it creates.
   */
  clientMcpSenderRegistry?: ClientMcpSenderRegistry;
  workspaceRegistry?: WorkspaceRegistry;
  /**
   * Returns every bridge generation that is still alive, including draining
   * generations no longer exposed by the workspace registry.
   */
  getSessionBridges?: () => readonly AcpSessionBridge[];
  workspaceTrustHotReloadAvailable?: boolean;
  getWorkspaceTrustPolicySnapshot?: () =>
    | DaemonTrustPolicySnapshot
    | Promise<DaemonTrustPolicySnapshot>;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance; trusted?: boolean },
  ) => Promise<WorkspaceRuntime>;
  disposeUnpublishedWorkspaceRuntime?: (
    runtime: WorkspaceRuntime,
  ) => Promise<void>;
  standbyPool?: StandbyChannelPool;
  registerPendingDirectBind?: (
    canonicalWorkspaceCwd: string,
    request: PendingDirectBindRequest,
  ) => () => void;
  onStandbyBindStateReady?: (reader: StandbyBindStateReader) => void;
  managedScratchRoot?: ManagedScratchRoot;
  validateWorkspaceRuntimeForPublication?: (
    runtime: WorkspaceRuntime,
  ) => Promise<WorkspaceRuntime>;
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  persistedHistory?: HistoryScope;
  workspaceRuntimeRemoval?: WorkspaceRuntimeRemovalController;
  primaryWorkspaceTrusted?: boolean;
  primaryRuntimeEnv?: WorkspaceRuntimeEnvMetadata;
  daemonEnv?: Readonly<NodeJS.ProcessEnv>;
  modelSelectionBaseEnv?: Readonly<NodeJS.ProcessEnv>;
  generatedUiModelEnv?: Readonly<NodeJS.ProcessEnv>;
  runtimePlatform?: NodeJS.Platform;
  voiceTranscriber?: WorkspaceVoiceRouteDeps['transcribe'];
  voiceCoordinator?: WorkspaceVoiceCoordinator;
  liveCoordinator?: LiveHostCoordinator;
  liveHostInstaller?: LiveHostInstaller;
  liveSessionCoordinator?: LiveSessionCoordinator;
  liveConversationWorkspace?: ConversationWorkspace;
  readLiveConversationScheduledTasks?: () => Promise<
    readonly DurableCronTask[]
  >;
  liveDiscoveryStableBaseDir?: string;
  checkLegacyConversationOwner?: () => Promise<void>;
  serveAppLifecycle?: ServeAppLifecycleController;
  validateLiveProviderCredential?: (
    credential: LiveProviderCredential,
  ) => Promise<void>;
  autofixFleet?: AutofixConcurrencyGate;
  readWatchEvidence?: ReadWatchEvidence;
  getAutofixFleetAuditHooks?: () => AutofixPrFleetAuditRouteHooks | undefined;
  repairModelRouter?: PrRepairModelRouter;
  getPrWatchDiagnostics?: () =>
    | import('./server/pr-watch-store.js').PrWatchDiagnosticsSnapshot
    | Promise<
        | import('./server/pr-watch-store.js').PrWatchDiagnosticsSnapshot
        | undefined
      >
    | undefined;
}

/**
 * Build the Express app for `qwen serve`. Pure function — no side effects on
 * the network or process; `runQwenServe` does the listen/signal handling.
 *
 * `getPort` is invoked lazily by the host-allowlist middleware so callers
 * binding to port 0 (ephemeral) can supply the actual port after `listen()`
 * resolves. Defaults to `opts.port` for callers (e.g. tests) that pin a port
 * up front.
 *
 * Route modules are registered below in middleware order. Keep this file as
 * the assembly point so auth/rate-limit/body-parser/REST/ACP/Web Shell order
 * stays reviewable in one place.
 *
 * **Workspace validation contract.** `createServeApp` itself does NOT
 * verify that `opts.workspace` exists or is a directory — it
 * canonicalizes via `canonicalizeWorkspace`, which falls back to
 * `path.resolve` on ENOENT so the app boots even against a missing
 * path. `runQwenServe` is the production entry point and DOES
 * perform the `fs.statSync` + `isDirectory()` boot-loud check before
 * calling this function. Tests inject synthetic paths (`/work/bound`
 * etc.) on purpose: they want to exercise the route layer's
 * canonicalization and `workspace_mismatch` translation without
 * needing a real directory on disk. If a future entry point binds
 * `createServeApp` directly to user input, it MUST replicate the
 * `runQwenServe` validation (or call into a shared helper if one is
 * extracted) — otherwise a non-existent `--workspace` would boot
 * a "healthy"-looking daemon whose every spawn fails with cryptic
 * child-process ENOENT.
 */
// Mirrors the bridge's session-idle reaper default (30 min). Used only to
// size the scheduled-task keepalive interval when no explicit timeout is set.
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const SCHEDULED_TASK_RESTORE_HEADROOM_MS = 10_000;
// Bounds for the keepalive interval: ≥30s (avoid busy-looping on a tiny custom
// timeout) and ≤10min (stay well inside the 30-min default reaper window).
const KEEPALIVE_MIN_INTERVAL_MS = 30_000;
const KEEPALIVE_MAX_INTERVAL_MS = 10 * 60_000;

/**
 * Sizes the keepalive heartbeat interval so a resident task session is beaten
 * BEFORE the idle reaper closes it. Targets a third of the reaper window, but
 * never exceeds HALF of it — so at least one heartbeat lands in time even for a
 * small custom timeout, where the 30s floor would otherwise overshoot the whole
 * window and let the session be reaped before the first beat. When the reaper is
 * disabled (idle timeout ≤ 0) sessions are never reaped, so heartbeats aren't
 * needed — the loop still runs (to revive re-enabled bound sessions) but at the
 * relaxed max cadence.
 */
export function computeKeepaliveIntervalMs(idleTimeoutMs: number): number {
  if (idleTimeoutMs <= 0) return KEEPALIVE_MAX_INTERVAL_MS;
  const target = Math.min(
    Math.max(KEEPALIVE_MIN_INTERVAL_MS, Math.floor(idleTimeoutMs / 3)),
    KEEPALIVE_MAX_INTERVAL_MS,
  );
  return Math.max(1, Math.min(target, Math.floor(idleTimeoutMs / 2)));
}

export function createServeApp(
  opts: ServeOptions,
  getPort: () => number = () => opts.port,
  deps: ServeAppDeps = {},
): Application {
  validateHostedHarnessProfile(opts);
  if (opts.profile === 'hosted-harness' && deps.manageScheduledTaskSessions) {
    throw new Error(
      '--profile hosted-harness cannot manage scheduled task sessions.',
    );
  }
  if (opts.profile === 'hosted-harness') opts = { ...opts, requireAuth: true };
  if (
    (opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce') &&
    deps.managedChildProcesses?.policy.snapshot().mode !== opts.childHeapMode
  ) {
    throw new TypeError('ACP admission requires managed child process wiring.');
  }
  if (
    opts.childHeapMode === 'enforce' &&
    ((deps.bridge && !deps.managedChildProcesses?.ownsBridge?.(deps.bridge)) ||
      deps.workspaceRegistry
        ?.listManaged()
        .some(
          (runtime) =>
            !deps.managedChildProcesses?.ownsBridge?.(runtime.bridge),
        ))
  ) {
    throw new TypeError(
      'ACP heap enforcement requires managed bridge ownership.',
    );
  }
  const daemonEnv = deps.daemonEnv ?? process.env;
  const daemonEnvAtBoot = Object.freeze({ ...daemonEnv });
  // Resolved once per daemon from the frozen launch env; both transcript
  // export surfaces (workspace sessions and standalone conversations) share
  // it so a co-resident daemon cannot relabel either.
  const exportChannel = resolveDaemonExportChannel(
    opts.profile,
    daemonEnvAtBoot,
  );
  const maxRegisteredWorkspaces = resolveMaxRegisteredWorkspaces(
    opts.maxRegisteredWorkspaces,
    daemonEnvAtBoot,
  );
  opts = { ...opts, maxRegisteredWorkspaces };
  if (
    deps.workspaceRegistry &&
    deps.workspaceRegistry.listAllEntries().filter((entry) => !entry.internal)
      .length > maxRegisteredWorkspaces
  ) {
    throw new Error(
      `Initial workspace registry exceeds the configured limit of ${maxRegisteredWorkspaces}.`,
    );
  }
  const tokenConfigured =
    typeof opts.token === 'string' && opts.token.length > 0;
  const authConfigured = tokenConfigured || deps.remoteOAuth !== undefined;
  if (opts.requireAuth === true && !authConfigured) {
    throw new Error(
      'createServeApp: requireAuth requires a non-empty bearer token.',
    );
  }
  const trustedLoopbackMode = isTrustedLoopbackMode({
    loopbackBind: isLoopbackBind(opts.hostname),
    tokenConfigured: authConfigured,
    requireAuth: opts.requireAuth === true,
  });
  // Unified admission caps for every long-lived stream surface
  // (issue #17554): one aggregate budget plus per-listener clamps, resolved
  // once and threaded through each surface's route deps.
  const sseAdmissionCaps = resolveSseAdmissionCaps(opts);
  let runtimeStopReady = false;
  let runtimeStopsClosing = false;
  const scheduledActivity = new WeakMap<WorkspaceRuntime, () => boolean>();
  const retentionStops = new Set<Promise<void>>();
  const retentionStopFailures = new Set<unknown>();
  const rehydratingWorkspaces = new Set<WorkspaceRuntime>();
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  // The scheduled-task helpers retain an outer watchdog for injected bridges.
  // A value above the timer ceiling is their explicit no-watchdog sentinel.
  const scheduledTaskRestoreTimeoutMs =
    sessionRestoreTimeoutMs + SCHEDULED_TASK_RESTORE_HEADROOM_MS >
    MAX_SESSION_RESTORE_TIMEOUT_MS
      ? MAX_SESSION_RESTORE_TIMEOUT_MS + 1
      : sessionRestoreTimeoutMs + SCHEDULED_TASK_RESTORE_HEADROOM_MS;
  if (deps.workspaceRuntimeRemoval && !deps.voiceCoordinator) {
    throw new Error(
      'createServeApp: deps.workspaceRuntimeRemoval requires the matching deps.voiceCoordinator.',
    );
  }
  if (
    (deps.workspaceTrustHotReloadAvailable === true ||
      deps.workspaceRuntimeRemoval !== undefined) &&
    deps.getSessionBridges === undefined
  ) {
    throw new Error(
      'createServeApp: runtime replacement/removal requires deps.getSessionBridges so session-id admission can inspect draining generations.',
    );
  }
  const app = express();
  const sandboxed = deps.executionSandbox !== undefined;
  const manageScheduledTaskSessions =
    deps.manageScheduledTaskSessions === true && !sandboxed;
  const enableInbox = deps.serveAppLifecycle !== undefined && !sandboxed;
  const serveAppLifecycle = installServeAppLifecycle(
    app,
    deps.serveAppLifecycle,
  );
  // Forward `maxSessions` into the default-constructed bridge so
  // direct callers of `createServeApp` (tests, embeds) get the same
  // cap they configured via `ServeOptions`. Previously the default
  // bridge silently fell back to `DEFAULT_MAX_SESSIONS` (128) and
  // only the `runQwenServe` path piped the option through.
  //
  // The primary workspace value advertised on `/capabilities`, used for the
  // `POST /session` cwd fallback, AND passed into the primary bridge must be
  // the SAME canonical form.
  // `deps.boundWorkspace` is the pre-canonicalized fast-path from
  // `runQwenServe`; when omitted we canonicalize ourselves.
  const injectedWorkspaceRegistry = deps.workspaceRegistry;
  const boundWorkspace =
    injectedWorkspaceRegistry?.primary.workspaceCwd ??
    deps.boundWorkspace ??
    canonicalizeWorkspace(opts.workspace ?? process.cwd());
  if (
    readSshWorkspace(boundWorkspace) ||
    injectedWorkspaceRegistry?.primary.routeFileSystemFactory.sshWorkspace
  ) {
    throw new Error(
      'Start qwen serve in a local workspace, then add the SSH workspace in the workspace picker.',
    );
  }
  if (injectedWorkspaceRegistry) {
    const primary = injectedWorkspaceRegistry.primary;
    const registryConflictCandidates = [
      {
        depName: 'deps.boundWorkspace',
        depValue: deps.boundWorkspace,
        registryValue: primary.workspaceCwd,
        detail: `deps.boundWorkspace=${JSON.stringify(deps.boundWorkspace)}`,
      },
      {
        depName: 'deps.bridge',
        depValue: deps.bridge,
        registryValue: primary.bridge,
        detail: 'deps.bridge is a different object',
      },
      {
        depName: 'deps.workspace',
        depValue: deps.workspace,
        registryValue: primary.workspaceService,
        detail: 'deps.workspace is a different object',
      },
      {
        depName: 'deps.fsFactory',
        depValue: deps.fsFactory,
        registryValue: primary.routeFileSystemFactory,
        detail: 'deps.fsFactory is a different object',
      },
      {
        depName: 'deps.clientMcpSenderRegistry',
        depValue: deps.clientMcpSenderRegistry,
        registryValue: primary.clientMcpSenderRegistry,
        detail: 'deps.clientMcpSenderRegistry is a different object',
      },
    ];
    for (const candidate of registryConflictCandidates) {
      if (
        candidate.depValue === undefined ||
        candidate.depValue === candidate.registryValue
      ) {
        continue;
      }
      throw new Error(
        'createServeApp: workspaceRegistry conflicts with ' +
          `${candidate.depName}: ${describeRegistryPrimaryForConflict(
            injectedWorkspaceRegistry,
          )}; ${candidate.detail}.`,
      );
    }
  }
  // Construct `fsFactory` BEFORE the bridge so the bridge can wire it
  // through `BridgeFileSystem` for ACP-side writeTextFile/readTextFile.
  // Default trust is `false` (test-safe). Embeds without `deps.fsFactory`
  // or `deps.bridge` will see agent writes rejected with
  // `untrusted_workspace` — warn once so the asymmetry is visible.
  if (
    !injectedWorkspaceRegistry &&
    !deps.fsFactory &&
    !deps.bridge &&
    !warnedDefaultTrust
  ) {
    warnedDefaultTrust = true;
    process.stderr.write(
      'qwen serve: createServeApp default fsFactory uses trusted=false ' +
        '— agent ACP writeTextFile calls will reject with untrusted_workspace. ' +
        'Inject deps.fsFactory (with explicit trust) or deps.bridge to override.\n',
    );
  }
  const fsFactory =
    injectedWorkspaceRegistry?.primary.routeFileSystemFactory ??
    resolveBridgeFsFactory({
      boundWorkspaces: [boundWorkspace],
      injected: deps.fsFactory,
      trusted: false,
    });
  const sessionShellCommandEnabled =
    !sandboxed &&
    opts.enableSessionShell === true &&
    (authConfigured || trustedLoopbackMode);
  // Reverse tool channel (issue #5626, Phase 2). Process-scoped registry that
  // bridges the daemon WS (per-connection `ClientMcpRegistrar`) and the ACP
  // child's `client_mcp/message` ext-method. Prefer the registry `runQwenServe`
  // already wired into its injected bridge (`deps.clientMcpSenderRegistry`) so
  // the bridge that answers the child and the WS provider share ONE map.
  // Standalone `createServeApp` (no injected bridge) builds its own and wires
  // it into the bridge it creates below. Inert until a WS client sends
  // `mcp_register` (gated by `clientMcpOverWs`).
  // Guard the split-brain case: an injected `deps.bridge` was already wired to
  // its own sender, so building a fresh registry here would leave the bridge
  // and this registry pointing at different maps. A caller injecting the bridge
  // must inject the matching registry too. Only enforced when `clientMcpOverWs`
  // is active — that's the only path that processes `mcp_*` frames, so without
  // it the registry is inert and a mismatch can't manifest (and the vast
  // majority of tests inject a fake bridge without ever touching client-MCP).
  if (
    opts.clientMcpOverWs === true &&
    deps.bridge &&
    !injectedWorkspaceRegistry &&
    !deps.clientMcpSenderRegistry
  ) {
    throw new Error(
      'createServeApp: deps.bridge requires deps.clientMcpSenderRegistry ' +
        'when clientMcpOverWs is enabled (the bridge is already wired to its ' +
        'own sender; a fresh registry here would be an orphan).',
    );
  }
  const clientMcpSenderRegistry =
    injectedWorkspaceRegistry?.primary.clientMcpSenderRegistry ??
    deps.clientMcpSenderRegistry ??
    new ClientMcpSenderRegistry();
  const primaryRuntimeEnvMetadata =
    injectedWorkspaceRegistry?.primary.env ?? deps.primaryRuntimeEnv;
  const primaryEffectiveEnv = getRuntimeEffectiveEnv(primaryRuntimeEnvMetadata);
  const trustedSkillsConfigStatus = createLazyWorkspaceSkillsStatusProvider({
    workspaceTrusted: true,
    autoDiscover: true,
  });
  const untrustedSkillsConfigStatus = createLazyWorkspaceSkillsStatusProvider({
    workspaceTrusted: false,
    includeUntrustedSkills: true,
    autoDiscover: true,
  });
  const getSkillsConfigStatus = (workspaceCwd: string, trusted: boolean) => {
    const obsolete = trusted
      ? untrustedSkillsConfigStatus
      : trustedSkillsConfigStatus;
    obsolete.invalidate?.(workspaceCwd);
    const provider = trusted
      ? trustedSkillsConfigStatus
      : untrustedSkillsConfigStatus;
    return provider(workspaceCwd);
  };
  const invalidateSkillsConfigStatus = (workspaceCwd: string) => {
    trustedSkillsConfigStatus.invalidate?.(workspaceCwd);
    untrustedSkillsConfigStatus.invalidate?.(workspaceCwd);
  };
  app.locals['invalidateSkillsConfigStatus'] = invalidateSkillsConfigStatus;
  const webTerminalRegistry = new WebTerminalRegistry();
  const webTerminalLocals = app.locals as {
    stopWebTerminalRegistry?: () => void;
    releaseWebTerminalsForWorkspace?: (workspaceCwd: string) => void;
  };
  webTerminalLocals.stopWebTerminalRegistry = () =>
    webTerminalRegistry.dispose();
  webTerminalLocals.releaseWebTerminalsForWorkspace = (workspaceCwd) =>
    webTerminalRegistry.releaseWorkspace(workspaceCwd);
  const acpHttpEnabledAtBoot =
    opts.profile !== 'hosted-harness' && resolveAcpHttpEnabled(daemonEnvAtBoot);
  if (deps.managedLocalWeb && opts.profile === 'hosted-harness') {
    throw new Error('Managed local WebShell requires an authenticated daemon.');
  }
  if (deps.managedLocalWeb && !acpHttpEnabledAtBoot) {
    throw new Error(
      'Managed local Web Terminal requires the ACP WebSocket dispatcher; unset QWEN_SERVE_ACP_HTTP=0.',
    );
  }
  const runtimePlatform = deps.runtimePlatform ?? process.platform;
  // Live Voice needs a Web Shell to control it. The audio endpoint is the Web
  // Shell page itself (`/live/web`) on every platform; the native macOS Host
  // (`/live/host`) is opt-in through QWEN_SERVE_LIVE_NATIVE_HOST=1.
  const liveVoiceSurfaceAvailable =
    !sandboxed &&
    opts.serveWebShell !== false &&
    typeof deps.webShellDir === 'string' &&
    acpHttpEnabledAtBoot;
  const liveNativeHostAvailable =
    liveVoiceSurfaceAvailable &&
    runtimePlatform === 'darwin' &&
    resolveLiveNativeHostEnabled(daemonEnvAtBoot);
  const primaryRuntimeTrustAuthoritative =
    deps.workspaceTrustHotReloadAvailable === true ||
    deps.primaryWorkspaceTrusted !== undefined ||
    injectedWorkspaceRegistry !== undefined;
  let primaryTrustRegistry = injectedWorkspaceRegistry;
  const isPrimaryWorkspaceTrusted = (): boolean => {
    if (!primaryRuntimeTrustAuthoritative) return true;
    const entry = primaryTrustRegistry?.primaryEntry;
    if (entry) {
      return (
        entry.state === 'active' && entry.current?.runtime.trusted === true
      );
    }
    return deps.primaryWorkspaceTrusted ?? false;
  };
  const primaryRuntimeTrustOptions = primaryRuntimeTrustAuthoritative
    ? { isWorkspaceTrusted: isPrimaryWorkspaceTrusted }
    : {};
  const capturePrimaryGenerationAssertion = (): (() => void) | undefined => {
    const registry = primaryTrustRegistry;
    if (!registry) return undefined;
    const guard = registry.primaryEntry.current?.guard;
    if (!guard) {
      return () => {
        throw new WorkspaceGenerationClosedError();
      };
    }
    return () => guard.assertOpen();
  };
  // The collaboration flag is resolved per workspace at request time (see
  // `isAgentCollaborationEnabledFor` below). One boot-time decision remains:
  // when no registered workspace has it on, the routes and recovery are never
  // registered, so enabling it for the first time still needs a
  // daemon restart — the setting keeps `requiresRestart: true` for that case.
  let standaloneSessionsAvailable = false;
  const gitWorkspaceCloneAvailable =
    !sandboxed &&
    deps.createWorkspaceRuntime !== undefined &&
    (deps.gitWorkspaceCloneAvailable ?? isGitAvailable());
  const localPathOpenAvailable =
    deps.localPathOpenAvailable ?? isLocalPathOpenAvailable();
  const localFileOpenAvailable =
    !sandboxed && localPathOpenAvailable && isLoopbackBind(opts.hostname);
  const { languageCodes, currentServeFeatures, ...serveFeatures } =
    createServeFeatures({
      opts,
      boundWorkspace,
      executionSandboxEnabled: sandboxed,
      persistSettingAvailable: deps.persistSetting !== undefined,
      modelPreferencesAvailable:
        deps.persistSettings !== undefined &&
        opts.profile !== 'hosted-harness' &&
        !opts.experimentalPairedEngines,
      sessionRetireIfIdleAvailable: () =>
        workspaceRegistry
          .listAll()
          .some(
            (runtime) =>
              runtime.trusted &&
              runtime.provenance !== 'live-conversation' &&
              !runtime.routeFileSystemFactory.sshWorkspace &&
              runtime.bridge.retireSessionIfIdle !== undefined,
          ),
      turnExtensionStoreLeaseAvailable: () =>
        supportsLocalExtensionTurnStore(
          path.join(Storage.getGlobalQwenDir(), 'extension-store'),
        ) &&
        workspaceRegistry
          .listAll()
          .some(
            (runtime) =>
              runtime.trusted &&
              !runtime.routeFileSystemFactory.sshWorkspace &&
              runtime.bridge.supportsTurnExtensionStoreLease === true,
          ),
      userSkillActivationAvailable:
        deps.persistUserSkillsActivation !== undefined,
      sessionArtifactsPersistenceAvailable:
        deps.sessionArtifactsPersistenceAvailable !== false,
      sessionGenerationAvailable: () => {
        const runtimes = workspaceRegistry.listAll();
        return (
          runtimes.length > 0 &&
          runtimes.every(
            (runtime) => runtime.bridge.generateSessionContent !== undefined,
          )
        );
      },
      sessionBtwStreamAvailable: () => {
        const runtimes = workspaceRegistry.listAll();
        return (
          runtimes.length > 0 &&
          runtimes.every(
            (runtime) => runtime.bridge.generateSessionBtwStream !== undefined,
          )
        );
      },
      currentSessionSchedulingAvailable:
        deps.manageScheduledTaskSessions === true &&
        deps.currentSessionSchedulingAvailable === true,
      workspaceGenerationAvailable: () => {
        const runtime = getActiveWorkspaceRuntime(
          workspaceRegistry.primaryEntry,
        );
        return runtime?.bridge.generateWorkspaceContent !== undefined;
      },
      workspaceGenerationOptionsAvailable: () =>
        workspaceRegistry.listEntries().some((entry) => {
          const runtime = getActiveWorkspaceRuntime(entry);
          return (
            runtime?.trusted === true &&
            runtime.bridge.generateWorkspaceContent !== undefined
          );
        }),
      // Registry injection supplies the primary workspace service through the
      // runtime, so it has the same reload surface as legacy deps.workspace.
      reloadAvailable:
        deps.workspace !== undefined || injectedWorkspaceRegistry !== undefined,
      channelControlAvailable:
        deps.getChannelWorkerControl !== undefined &&
        deps.setChannelWorkerSelection !== undefined &&
        deps.stopChannelWorker !== undefined,
      channelManagementAvailable: deps.channelManagementService !== undefined,
      channelReloadAvailable: () => {
        if (deps.reloadChannelWorker === undefined) return false;
        const control = deps.getChannelWorkerControl?.();
        if (control) {
          return (
            control.enabled &&
            control.selection !== null &&
            control.workers.length > 0
          );
        }
        return (
          deps.getChannelWorkerSnapshots?.().some((worker) => worker.enabled) ||
          deps.getChannelWorkerSnapshot?.().enabled ||
          false
        );
      },
      sessionShellCommandEnabled,
      multiWorkspaceSessionsEnabled: () =>
        workspaceRegistry.listEntries().length > 1,
      // Present only while the routes are: a workspace opted in after boot
      // does not mount them until the daemon restarts.
      agentCollaborationEnabled: () =>
        agentCollaborationRoutesMounted && anyAgentCollaborationEnabled(),
      dynamicWorkspaceRegistrationAvailable:
        deps.createWorkspaceRuntime !== undefined,
      persistentWorkspaceRegistrationAvailable:
        deps.workspaceRegistrationStore !== undefined,
      // Scratch creation is advertised only while every managed runtime still
      // respects the root boundary and a complete disposal owner is present.
      scratchWorkspaceRegistrationAvailable: () =>
        deps.createWorkspaceRuntime !== undefined &&
        deps.managedScratchRoot !== undefined &&
        deps.workspaceRuntimeRemoval !== undefined &&
        workspaceRegistry
          .listManaged()
          .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
          .every((runtime) =>
            isScratchRootCompatible(
              runtime.workspaceCwd,
              deps.managedScratchRoot!.canonicalRoot,
            ),
          ),
      gitWorkspaceCloneAvailable,
      // `realtime_voice` keeps meaning "a native Host can attach": shipped
      // clients answer it with a macOS install prompt. `appLocals` also feeds
      // dynamic capabilities installed after boot (e.g. `session_pr_refresh`).
      appLocals: app.locals,
      liveNativeHostAvailable,
      standaloneSessionsAvailable: () => standaloneSessionsAvailable,
      acpHttpEnabled: acpHttpEnabledAtBoot,
      workspaceRuntimeRemovalAvailable:
        deps.workspaceRuntimeRemoval !== undefined,
      workspaceDirectoriesAvailable:
        deps.persistSetting !== undefined &&
        opts.experimentalPairedEngines !== true,
      nativeDirectoryPickerAvailable:
        deps.nativeDirectoryPickerAvailable ??
        isNativeDirectoryPickerAvailable(),
      workspaceRuntimeStopAvailable: () =>
        runtimeStopReady && !runtimeStopsClosing,
      workspaceRuntimeAvailable: () => {
        const runtimes = workspaceRegistry.list();
        return (
          runtimes.length > 0 &&
          runtimes.every((runtime) =>
            supportsWorkspaceRuntimeLifecycle(runtime.bridge),
          )
        );
      },
      localPathOpenAvailable,
      localFileOpenAvailable,
      localTerminalOpenAvailable:
        deps.localTerminalOpenAvailable ?? isLocalTerminalAvailable(),
      workspaceTrustHotReloadAvailable:
        deps.workspaceTrustHotReloadAvailable === true,
      isPrimaryWorkspaceTrusted: () => isPrimaryWorkspaceTrusted(),
      ...(deps.workspaceTrustHotReloadAvailable === true
        ? {
            getEnv: () => {
              const entry = primaryTrustRegistry?.primaryEntry;
              const runtimeEnv =
                entry?.state === 'active'
                  ? entry.current?.runtime.env
                  : undefined;
              return getRuntimeEffectiveEnv(runtimeEnv) ?? daemonEnv;
            },
          }
        : primaryEffectiveEnv
          ? { env: primaryEffectiveEnv }
          : {}),
    });
  let serveSettingsVersion = 0;
  const generatedUiPolicy = createGeneratedUiPolicyNotifier();
  const invalidateServeFeaturesCache = () => {
    serveSettingsVersion += 1;
    serveFeatures.invalidateServeFeaturesCache();
    generatedUiPolicy.notify();
  };
  const getVoiceCacheVersion = () =>
    serveSettingsVersion + (deps.getVoiceCacheVersion?.() ?? 0);
  (
    app.locals as {
      invalidateServeFeaturesCache?: () => void;
      getVoiceCacheVersion?: () => number;
    }
  ).invalidateServeFeaturesCache = invalidateServeFeaturesCache;
  (
    app.locals as {
      getVoiceCacheVersion?: () => number;
    }
  ).getVoiceCacheVersion = () => serveSettingsVersion;
  const statusProvider =
    deps.statusProvider ??
    createDaemonStatusProvider(
      primaryEffectiveEnv ? { env: primaryEffectiveEnv } : {},
    );
  let reclaimIdleAcp: IdleAcpReclaimer | undefined;
  let defaultBridgeForAdmission: AcpSessionBridge | undefined;
  // Embedded callers have no earlier CLI validation. Reject unsafe origins
  // before creating the monitor or bridge so failed apps own no resources.
  const parsedAllowOrigins = parseAllowOriginPatterns(opts.allowOrigins ?? []);
  if (parsedAllowOrigins.allowAny && !opts.token) {
    throw new Error(
      `Refusing to start with --allow-origin '*' but no bearer token ` +
        `configured. '*' admits any cross-origin browser to the API; ` +
        `without a token, any local page can drive the daemon. Set a ` +
        `token or list specific origins instead of '*'.`,
    );
  }
  if (
    parsedAllowOrigins.loopbackPortWildcards &&
    parsedAllowOrigins.loopbackPortWildcards.length > 0 &&
    !opts.token
  ) {
    throw new Error(
      `Refusing to start with a loopback port wildcard in --allow-origin ` +
        `but no bearer token configured. A port wildcard admits any page ` +
        `served from that loopback host, on any port; without a token, any ` +
        `local page can drive the daemon. Set a token or list specific ` +
        `origins instead.`,
    );
  }
  const nonLoopbackHttpOrigin = findNonLoopbackHttpOrigin(parsedAllowOrigins);
  if (nonLoopbackHttpOrigin && !authConfigured) {
    throw new Error(
      `Refusing to start with --allow-origin ${JSON.stringify(
        nonLoopbackHttpOrigin,
      )} but no bearer token configured. Non-loopback HTTP(S) browser ` +
        `origins can drive the full operator API, including code execution ` +
        `as the daemon user. Set a token, configure remote OAuth, or use a ` +
        `loopback origin.`,
    );
  }
  if (deps.managedLocalWeb) {
    if (deps.remoteOAuth !== undefined) {
      throw new Error('Managed local WebShell does not support remote OAuth.');
    }
    if (!opts.requireAuth || !opts.token) {
      throw new Error(
        'Managed local WebShell requires an authenticated daemon.',
      );
    }
  }
  const managedLocalJava = deps.managedLocalWeb
    ? parseManagedLocalJavaUrl(deps.managedLocalWeb.javaUrl)
    : undefined;
  const healthMonitors = createServeHealthMonitors(
    !deps.bridge && !injectedWorkspaceRegistry,
    opts.loadAdmission !== false,
    deps,
    app.locals,
    boundWorkspace,
    opts.daemonMemoryBudget,
  );
  const totalSessionAdmission =
    !deps.bridge && !injectedWorkspaceRegistry
      ? createTotalSessionAdmissionController({
          maxTotalSessions: opts.maxTotalSessions,
          getBridges: () =>
            defaultBridgeForAdmission ? [defaultBridgeForAdmission] : [],
          ...(healthMonitors.loadAdmission
            ? { loadAdmission: healthMonitors.loadAdmission }
            : {}),
        })
      : undefined;
  const defaultSessionOwnerIndex = !injectedWorkspaceRegistry
    ? createWorkspaceSessionOwnerIndex()
    : undefined;
  const acpChildArgs = acpChildExtraArgs(opts);
  const attachmentsRoots = sessionAttachmentsRoots(
    boundWorkspace,
    Storage.getRuntimeBaseDir(),
  );
  const defaultBridgeChannels = () => {
    const channelFactory =
      acpChildArgs || deps.managedChildProcesses
        ? createSpawnChannelFactory({
            processRegistry: deps.managedChildProcesses?.registry,
            childHeapPolicy: deps.managedChildProcesses?.policy,
            ...(deps.managedChildProcesses
              ? {
                  reclaimIdleChild: async (signal?: AbortSignal) => {
                    await reclaimIdleAcp?.(
                      hashDaemonWorkspace(boundWorkspace),
                      signal,
                    );
                  },
                }
              : {}),
            extraArgs: acpChildArgs,
          })
        : undefined;
    if (!opts.experimentalPairedEngines) {
      return channelFactory ? { channelFactory } : {};
    }
    return {
      executionEngines: createPairedExecutionEngines({
        legacy: channelFactory ?? defaultSpawnChannelFactory,
        runtimeBaseDir: Storage.getRuntimeBaseDir(),
        getWorktreeRoot: () => {
          const primaryRuntime =
            primaryTrustRegistry?.primaryEntry.current?.runtime;
          if (primaryRuntime) {
            return resolveRuntimeWorktreeRootSetting(primaryRuntime);
          }
          return resolveWorkspaceWorktreeRootSetting(boundWorkspace, {
            environment: daemonEnv,
            workspaceTrusted: isPrimaryWorkspaceTrusted(),
          });
        },
        managed: deps.managedExecutionEngine,
      }),
    };
  };
  let bridge: AcpSessionBridge;
  try {
    bridge =
      injectedWorkspaceRegistry?.primary.bridge ??
      deps.bridge ??
      createAcpSessionBridge({
        isWorkflowModeWriteAllowed: (sessionId): boolean => {
          const registry = primaryTrustRegistry;
          if (!registry) return false;
          const owner = registry.resolveLiveSessionOwner(sessionId);
          const entry = registry.primaryEntry;
          return (
            owner.kind === 'found' &&
            owner.runtime.trusted &&
            owner.runtime.bridge === defaultBridgeForAdmission &&
            entry.state === 'active' &&
            entry.current?.runtime === owner.runtime &&
            !entry.current.guard.closed
          );
        },
        artifactSnapshotRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        resolveWorktreeRoot: () => {
          const primaryRuntime =
            primaryTrustRegistry?.primaryEntry.current?.runtime;
          if (primaryRuntime) {
            return tryReadRuntimeWorktreeRoot(primaryRuntime)?.normalized;
          }
          const raw = resolveWorkspaceWorktreeRootSetting(boundWorkspace, {
            environment: daemonEnv,
            workspaceTrusted: isPrimaryWorkspaceTrusted(),
          });
          return raw.startsWith('\0') ? undefined : raw;
        },
        sessionAttachmentsRoot: attachmentsRoots.root,
        sessionAttachmentsFallbackRoot: attachmentsRoots.fallback,
        maxSessions: opts.maxSessions,
        ...(totalSessionAdmission
          ? { freshSessionAdmission: totalSessionAdmission.admit }
          : {}),
        ...(defaultSessionOwnerIndex
          ? {
              sessionLifecycle:
                defaultSessionOwnerIndex.handleBridgeSessionLifecycle,
            }
          : {}),
        onControlRpcOutcome: healthMonitors.recordAcpControlRpcOutcome,
        maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession,
        eventRingSize: opts.eventRingSize,
        eventRingMaxBytes: opts.eventRingMaxBytes,
        compactedReplayMaxBytes: opts.compactedReplayMaxBytes,
        maxJournalEvents: opts.maxJournalEvents,
        maxJournalBytes: opts.maxJournalBytes,
        initializeTimeoutMs: opts.initializeTimeoutMs,
        sessionRestoreTimeoutMs,
        permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        ...defaultBridgeChannels(),
        boundWorkspace,
        sessionShellCommandEnabled,
        // Wire the production status provider so direct embeds / tests
        // that don't inject `deps.bridge` get daemon env + preflight cells.
        statusProvider,
        ...createServerSameHostBridgeOptions({
          workspaceCwd: boundWorkspace,
          fsFactory,
          allowSameHostToolWritesOutsideWorkspace:
            !sandboxed && deps.fsFactory === undefined,
          blockDelegatedWrites: sandboxed,
          isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
          daemonLog: deps.daemonLog,
        }),
        // Reverse tool channel: answer the child's `client_mcp/message`
        // ext-method by reaching the WS connection that hosts the named server.
        clientMcpSender: clientMcpSenderRegistry.lookup,
      });
  } catch (error) {
    healthMonitors.dispose();
    throw error;
  }
  if (!injectedWorkspaceRegistry && !deps.bridge) {
    defaultBridgeForAdmission = bridge;
  }
  const archiveCoordinator = new SessionArchiveCoordinator(
    (repoDir, operation, resolvedRepoCommonDir) =>
      withWorkspaceSnapshotConsumers(
        workspaceRegistry,
        repoDir,
        operation,
        resolvedRepoCommonDir,
      ),
  );
  const conversationRuntimeActivity =
    deps.liveConversationWorkspace ||
    injectedWorkspaceRegistry?.listAll().some(isInternalWorkspaceRuntime)
      ? new ConversationRuntimeActivityGate()
      : undefined;
  (
    app.locals as {
      sessionArchiveCoordinator?: SessionArchiveCoordinator;
    }
  ).sessionArchiveCoordinator = archiveCoordinator;
  if (conversationRuntimeActivity) {
    (
      app.locals as {
        conversationRuntimeActivity?: ConversationRuntimeActivityGate;
      }
    ).conversationRuntimeActivity = conversationRuntimeActivity;
  }

  const cleanupSession = (runtime: WorkspaceRuntime, sessionId: string) =>
    runWithWorkspaceRuntimeStorage(runtime, () =>
      deleteDaemonSessionIfOrphan({
        sessionId,
        service: createWorkspaceRuntimeSessionService(runtime),
        bridge: runtime.bridge,
        coordinator: archiveCoordinator,
        runtimeWorkspaceCwd: runtime.workspaceCwd,
      }),
    );

  installSelfOriginStripMiddleware(app, getPort, opts.hostname);

  // Park the factory on `app.locals` so route handlers can pick it up
  // via `req.app.locals.fsFactory` without re-threading the value
  // through every handler signature.
  (app.locals as { fsFactory?: WorkspaceFileSystemFactory }).fsFactory =
    fsFactory;
  // Surface the bound workspace on `app.locals` so file routes can
  // compute workspace-relative response paths without re-resolving.
  (app.locals as { boundWorkspace?: string }).boundWorkspace = boundWorkspace;

  const { deviceFlowRegistry, getSupportedDeviceFlowProviders } =
    setupDeviceFlowRegistry({
      app,
      bridge,
      registry: deps.deviceFlowRegistry,
      providers: deps.deviceFlowProviders,
      // Phase 4: fan device-flow events out to the primary and every trusted
      // secondary runtime bridge, so workspace-qualified ACP clients receive
      // their own flow's events. Resolved lazily: the registry is created
      // before the workspace registry exists, but by the time a flow emits,
      // `app.locals` holds the populated registry.
      resolveEventBridges: () => {
        const reg = (app.locals as { workspaceRegistry?: WorkspaceRegistry })
          .workspaceRegistry;
        if (!reg) return [bridge];
        return reg
          .listAll()
          .filter((rt) => rt.trusted)
          .map((rt) => rt.bridge);
      },
    });

  const { daemonLog } = deps;

  const sendBridgeError: SendBridgeError = (res, err, ctx) =>
    sendBridgeErrorResponse(res, err, ctx, daemonLog);
  const sendPermissionVoteError = (
    res: import('express').Response,
    err: unknown,
    ctx: { route: string; sessionId?: string },
  ) => sendPermissionVoteErrorResponse(res, err, ctx, daemonLog);

  const workspace: DaemonWorkspaceService =
    injectedWorkspaceRegistry?.primary.workspaceService ??
    deps.workspace ??
    createDaemonWorkspaceService({
      boundWorkspace,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      contextFilename: deps.contextFilename ?? 'QWEN.md',
      statusProvider,
      workspaceProvidersStatusProvider: createWorkspaceProvidersStatusProvider({
        ...(primaryEffectiveEnv ? { env: primaryEffectiveEnv } : {}),
        workspaceTrusted: isPrimaryWorkspaceTrusted(),
      }),
      workspaceSkillsStatusProvider: createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: isPrimaryWorkspaceTrusted(),
      }),
      ...(primaryEffectiveEnv ? { skillInstallEnv: primaryEffectiveEnv } : {}),
      ...(primaryEffectiveEnv ? { voiceEnv: primaryEffectiveEnv } : {}),
      isChannelLive: () =>
        bridge.isWorkspaceControlLive?.() ?? bridge.isChannelLive(),
      persistDisabledTools:
        deps.persistDisabledTools ??
        (async () => {
          throw new Error(
            'setWorkspaceToolEnabled requires persistDisabledTools in ServeAppDeps',
          );
        }),
      persistDisabledSkills:
        deps.persistDisabledSkills ??
        (async () => {
          throw new Error(
            'setWorkspaceSkillEnabled requires persistDisabledSkills in ServeAppDeps',
          );
        }),
      persistDisabledSkillsBatch:
        deps.persistDisabledSkillsBatch ??
        (async () => {
          throw new Error(
            'setWorkspaceSkillsEnabled requires persistDisabledSkillsBatch in ServeAppDeps',
          );
        }),
      queryWorkspaceStatus: (method, idle, params) =>
        bridge.queryWorkspaceStatus(method, idle, params),
      invokeWorkspaceCommand: (method, ...args) =>
        bridge.invokeWorkspaceCommand(method, ...args),
      preheatAcpChild: () => bridge.preheat(),
      refreshExtensionsForAllSessions: (sessionIds) =>
        sessionIds === undefined
          ? bridge.refreshExtensionsForAllSessions()
          : bridge.refreshExtensionsForAllSessions(undefined, { sessionIds }),
      ...(deps.persistSetting ? { persistSetting: deps.persistSetting } : {}),
      ...(deps.persistSettings
        ? { persistSettings: deps.persistSettings }
        : {}),
      getVoiceCacheVersion,
      publishWorkspaceEvent: (event) => {
        if (
          event.type === 'settings_changed' ||
          event.type === 'settings_reloaded'
        ) {
          invalidateServeFeaturesCache();
        }
        bridge.publishWorkspaceEvent(event);
      },
    });
  const workspaceRegistry =
    injectedWorkspaceRegistry ??
    createSingleWorkspaceRegistry(
      {
        workspaceId: hashDaemonWorkspace(boundWorkspace),
        workspaceCwd: boundWorkspace,
        sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        primary: true,
        trusted: deps.primaryWorkspaceTrusted ?? false,
        env: primaryRuntimeEnvMetadata ?? {
          mode: 'parent-process',
          overlayKeys: [],
          effectiveEnv: daemonEnv,
        },
        bridge,
        workspaceService: workspace,
        routeFileSystemFactory: fsFactory,
        clientMcpSenderRegistry,
      },
      defaultSessionOwnerIndex
        ? {
            sessionOwnerIndex: defaultSessionOwnerIndex,
            scanUnindexedOwners: deps.bridge !== undefined,
          }
        : {},
    );
  (app.locals as { workspaceRegistry?: WorkspaceRegistry }).workspaceRegistry =
    workspaceRegistry;
  const getSessionBridges =
    deps.getSessionBridges ??
    (() => workspaceRegistry.listManaged().map((runtime) => runtime.bridge));
  const requestedSessionIdAdmission = createRequestedSessionIdAdmission({
    archiveCoordinator,
    getBridges: getSessionBridges,
    getPersistenceTargets: () =>
      workspaceRegistry.listManaged().map((runtime) => ({
        workspaceCwd: runtime.workspaceCwd,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
      })),
    getBridgeWorkspaceId: (bridge) =>
      workspaceRegistry
        .listAllEntries()
        .find((entry) => entry.current?.runtime.bridge === bridge)?.workspaceId,
  });
  primaryTrustRegistry = workspaceRegistry;
  const primaryRuntime = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary,
  );
  const primaryRuntimeEffectiveEnv = createLiveWorkspaceDelegate(
    () => getRuntimeEffectiveEnv(workspaceRegistry.primary.env) ?? daemonEnv,
  );
  const voiceCoordinator =
    deps.voiceCoordinator ?? new WorkspaceVoiceCoordinator();
  const acquirePrimaryVoiceLease = () => {
    const entry = workspaceRegistry.primaryEntry;
    const runtime =
      entry.state === 'active' ? entry.current?.runtime : undefined;
    return runtime
      ? voiceCoordinator.acquire(runtime)
      : ({ kind: 'rejected', reason: 'draining' } as const);
  };
  const primaryBoundWorkspace = primaryRuntime.workspaceCwd;
  const primaryBridge = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.bridge,
  );
  const primaryWorkspace = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.workspaceService,
  );
  const primaryRouteFileSystemFactory = createLiveWorkspaceDelegate(
    () => workspaceRegistry.primary.routeFileSystemFactory,
  );
  const loadLiveSettings = () =>
    loadSettings(primaryBoundWorkspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    }).merged;
  const readRestrictedModelSettings = createRestrictedModelSettingsReader(
    primaryBoundWorkspace,
    deps.modelSelectionBaseEnv ?? daemonEnvAtBoot,
  );
  const loadedSettingsAtBoot = (() => {
    try {
      return loadSettings(primaryBoundWorkspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: true,
        workspaceTrusted: false,
      });
    } catch {
      return undefined;
    }
  })();
  const liveSettingsAtBoot = loadedSettingsAtBoot?.merged;
  // The collaboration opt-in is workspace-scoped like the feature itself:
  // every surface resolves it from the same per-workspace merge a hosted
  // session sees (workspace scope wins), and the env var stays the
  // operator's process-wide override. The predicate is consulted at request
  // time, so a workspace registered or reconfigured after boot is seen
  // without a daemon restart. A daemon that joined another coordinator as an
  // Agent Host may still coordinate its own workspace when that workspace
  // opts in (plan decision 5: being a runtime is independent of the flag).
  const readAgentCollaborationSetting =
    createAgentCollaborationSettingsReader();
  // Process scope is fixed per server instance; workspace settings stay live.
  const agentCollaborationEnabledByEnv =
    process.env['QWEN_CODE_ENABLE_AGENT_COLLABORATION'] === '1';
  const isAgentCollaborationEnabledFor = Object.assign(
    (workspaceCwd: string): boolean => {
      if (agentCollaborationEnabledByEnv) return true;
      return readAgentCollaborationSetting(workspaceCwd);
    },
    {
      forPass: (): ((workspaceCwd: string) => boolean) => {
        if (agentCollaborationEnabledByEnv) return () => true;
        return readAgentCollaborationSetting.forPass();
      },
    },
  );
  // `experimental.agentChainLimit` for session agents, read per use like the
  // opt-in above. Unreadable settings fall back to the default (unlimited).
  const agentChainLimitFor = (workspaceCwd: string): number => {
    try {
      const settings = runWithoutDebugLogSession(() =>
        loadSettings(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      return normalizeAgentChainLimit(
        settings.merged.experimental?.agentChainLimit,
      );
    } catch {
      return normalizeAgentChainLimit(undefined);
    }
  };
  // `experimental.agentTokenBudget`: tokens agents may spend in a chat
  // session between two human messages before they stop waking each other.
  const agentTokenBudgetFor = (workspaceCwd: string): number => {
    try {
      const settings = runWithoutDebugLogSession(() =>
        loadSettings(workspaceCwd, {
          preserveInvalidWorkspaceSettings: true,
        }),
      );
      return normalizeAgentTokenBudget(
        settings.merged.experimental?.agentTokenBudget,
      );
    } catch {
      return normalizeAgentTokenBudget(undefined);
    }
  };
  // Whether the routes and recovery exist at all. Evaluated at call time over
  // the registry rather than snapshotted at boot.
  let agentCollaborationRoutesMounted = false;
  // Only trusted workspaces count: an untrusted one cannot use collaboration,
  // and reading its settings is itself something untrusted access must not do
  // (the loader writes debug logs).
  const anyAgentCollaborationEnabled = () => {
    const enabledFor = isAgentCollaborationEnabledFor.forPass();
    return workspaceRegistry
      .listAll()
      .some((runtime) => runtime.trusted && enabledFor(runtime.workspaceCwd));
  };

  const liveConfigAtBoot = liveSettingsAtBoot
    ? readLiveVoiceConfiguration(liveSettingsAtBoot)
    : undefined;
  let liveVoiceEnabled =
    liveVoiceSurfaceAvailable && liveConfigAtBoot?.enabled === true;
  (
    app.locals as {
      liveVoiceEnabled?: boolean;
      liveVoiceSurfaceAvailable?: boolean;
    }
  ).liveVoiceEnabled = liveVoiceEnabled;
  (
    app.locals as {
      liveVoiceEnabled?: boolean;
      liveVoiceSurfaceAvailable?: boolean;
    }
  ).liveVoiceSurfaceAvailable = liveVoiceSurfaceAvailable;
  const resolveLiveCredential = () => {
    let settings;
    try {
      settings = loadLiveSettings();
    } catch {
      throw new LiveProviderConfigError(
        'Live provider settings could not be loaded.',
      );
    }
    return resolveLiveProviderCredential(settings, { env: daemonEnv });
  };
  const liveCoordinator =
    deps.liveCoordinator ??
    new LiveHostCoordinator({
      shortcut: liveConfigAtBoot?.shortcut,
      getProviderReadiness: () => {
        try {
          resolveLiveCredential();
          return { state: 'ready' };
        } catch (error) {
          return {
            state: 'unavailable',
            blocker: 'provider_config',
            message:
              error instanceof LiveProviderConfigError &&
              error.message === 'Live Voice is disabled.'
                ? 'Live Voice is disabled in settings.'
                : 'Live provider configuration is incomplete.',
          };
        }
      },
    });
  const stableLiveDiscoveryBaseDir = path.resolve(
    deps.liveDiscoveryStableBaseDir ?? getStableLiveDiscoveryBaseDir(),
  );
  liveCoordinator.setAppshotReadiness(
    liveVoiceEnabled && deps.liveConversationWorkspace
      ? {
          state: 'checking',
          message: 'Checking the dedicated Live Appshot channel.',
        }
      : {
          state: 'unavailable',
          message: 'The Live Appshot channel is unavailable.',
        },
  );
  let standaloneSessionService: StandaloneSessionService | undefined;
  const conversationRuntimeManager = deps.liveConversationWorkspace
    ? new ConversationRuntimeManager({
        checkLegacyOwner:
          deps.checkLegacyConversationOwner ??
          (() =>
            checkLegacyConversationRuntimeOwner({
              stableBaseDir: stableLiveDiscoveryBaseDir,
            })),
        workspace: deps.liveConversationWorkspace,
        registry: workspaceRegistry,
        publishRuntime: async (canonicalRoot, validate) => {
          const runtime = await workspaceManagementHandle.publishOwnedRuntime(
            canonicalRoot,
            'live-conversation',
            async (candidate) => {
              await validate(candidate);
              try {
                await deps.liveConversationWorkspace!.revalidate();
              } catch (error) {
                throw conversationRootCompromisedError(error);
              }
            },
          );
          invalidateServeFeaturesCache();
          return runtime;
        },
        quarantineRuntime: async (runtime) => {
          liveCoordinatorSealed = true;
          liveVoiceEnabled = false;
          (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled =
            false;
          liveCoordinator.setAppshotReadiness({
            state: 'unavailable',
            message: 'The Live Appshot channel is unavailable.',
          });
          invalidateServeFeaturesCache();
          await Promise.all([
            (
              app.locals as {
                sealAndWaitLiveCoordinator?: () => Promise<void>;
              }
            ).sealAndWaitLiveCoordinator?.() ?? Promise.resolve(),
            conversationRuntimeActivity!.sealAndWait(),
            publishLiveVoiceEnabled(false),
          ]);
          await workspaceManagementHandle.quarantineOwnedRuntime(runtime);
        },
        onTerminalQuarantine: (runtime) => {
          standaloneSessionService?.freezeForTerminalQuarantine(runtime);
        },
      })
    : undefined;
  let liveBoundRuntime: WorkspaceRuntime | undefined;
  let liveBindingPromise: Promise<WorkspaceRuntime> | undefined;
  let liveRuntimeBootPromise: Promise<void> | undefined;
  let liveRuntimeBootResult: WorkspaceRuntime | undefined;
  let liveRuntimeBootWarned = false;
  let liveAppshotChannelPromise: Promise<void> | undefined;
  let liveCoordinatorSealed = false;
  const clearLiveRuntimeHandlers = (runtime: WorkspaceRuntime): void => {
    const handlers: Array<((handler: undefined) => void) | undefined> = [
      runtime.bridge.setLiveScreenContextCaptureHandler,
      runtime.bridge.setLiveTaskToolRequestHandler,
      runtime.bridge.setLiveSpeakToUserHandler,
    ];
    for (const clear of handlers) {
      try {
        clear?.call(runtime.bridge, undefined);
      } catch {
        continue;
      }
    }
  };
  const bindLiveRuntimeHandlers = (runtime: WorkspaceRuntime): void => {
    if (liveCoordinatorSealed) {
      throw new Error('Live Voice is shutting down.');
    }
    const setScreenHandler = runtime.bridge.setLiveScreenContextCaptureHandler;
    const setTaskHandler = runtime.bridge.setLiveTaskToolRequestHandler;
    const setSpeakHandler = runtime.bridge.setLiveSpeakToUserHandler;
    if (!setScreenHandler) {
      throw new Error('Live conversation runtime has no Appshot channel.');
    }
    if (!setTaskHandler) {
      throw new Error('Live conversation runtime has no task-tool channel.');
    }
    if (!setSpeakHandler) {
      throw new Error('Live conversation runtime has no speech channel.');
    }
    liveBoundRuntime = runtime;
    try {
      setScreenHandler.call(runtime.bridge, ({ callerSessionId }) =>
        liveCoordinator.captureVisualContext(callerSessionId),
      );
      setTaskHandler.call(runtime.bridge, (info) =>
        liveTaskService.handle(info),
      );
      setSpeakHandler.call(runtime.bridge, ({ callerSessionId, message }) =>
        liveSessionCoordinator.speakToUser(callerSessionId, message),
      );
    } catch (error) {
      clearLiveRuntimeHandlers(runtime);
      throw error;
    }
  };
  const ensureLiveConversationRuntime = (): Promise<WorkspaceRuntime> => {
    if (liveCoordinatorSealed) {
      return Promise.reject(new Error('Live Voice is shutting down.'));
    }
    if (liveBindingPromise) return liveBindingPromise;
    const pending = (async (): Promise<WorkspaceRuntime> => {
      await serveAppLifecycle.awaitBootAdmission();
      if (!conversationRuntimeManager) {
        throw new Error('Live conversation runtime is unavailable.');
      }
      const runtime = await conversationRuntimeManager.ensure();
      if (liveCoordinatorSealed) {
        throw new Error('Live Voice is shutting down.');
      }
      bindLiveRuntimeHandlers(runtime);
      const notifyRuntimeReady = (
        app.locals as {
          onConversationRuntimeReady?: () => void;
        }
      ).onConversationRuntimeReady;
      if (notifyRuntimeReady) {
        void Promise.resolve()
          .then(notifyRuntimeReady)
          .catch(() => undefined);
      }
      return runtime;
    })().finally(() => {
      if (liveBindingPromise === pending) liveBindingPromise = undefined;
    });
    liveBindingPromise = pending;
    return pending;
  };
  const describeConversationBootError = (error: unknown): string => {
    // Boot errors wrap the real failure in generic ownership messages; walk
    // the cause chain so the log names the innermost root cause.
    const messages: string[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (
      current instanceof Error &&
      !seen.has(current) &&
      messages.length < 8
    ) {
      seen.add(current);
      messages.push(current.message);
      current = current.cause;
    }
    return messages.length > 0 ? messages.join(' <- ') : String(error);
  };
  const startConversationRuntimeBoot = (): Promise<void> => {
    if (liveRuntimeBootPromise) return liveRuntimeBootPromise;
    const pending = ensureLiveConversationRuntime()
      .then((runtime) => {
        liveRuntimeBootResult = runtime;
        liveRuntimeBootWarned = false;
      })
      .catch((error) => {
        // Boot failures surface to clients only as a generic 503; log the
        // root cause once per failure episode so stalls are diagnosable.
        if (!liveRuntimeBootWarned) {
          liveRuntimeBootWarned = true;
          // writeStderrLineSafe must not throw even on a dead stderr; the
          // latch stays set so a lost line cannot spin per retry either.
          writeStderrLineSafe(
            `qwen serve: Conversations runtime boot failed: ${describeConversationBootError(error)}`,
          );
        }
        throw error;
      })
      .finally(() => {
        if (liveRuntimeBootPromise === pending) {
          liveRuntimeBootPromise = undefined;
        }
      });
    liveRuntimeBootPromise = pending;
    return pending;
  };
  if (liveVoiceEnabled) {
    serveAppLifecycle.setBootStarter(startConversationRuntimeBoot);
  }
  if (manageScheduledTaskSessions && deps.liveConversationWorkspace) {
    const readTasks =
      deps.readLiveConversationScheduledTasks ??
      (() => readCronTasks(deps.liveConversationWorkspace!.rootPath));
    void readTasks()
      .then((tasks) => {
        if (collectBoundSessionIds(tasks).length > 0) {
          return startConversationRuntimeBoot();
        }
        return undefined;
      })
      .catch((error) => {
        process.stderr.write(
          `qwen serve: failed to restore the Conversations runtime for scheduled tasks: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
  }
  const ensureConversationRuntimeWithLifecycle = async () => {
    await serveAppLifecycle.startBoot(startConversationRuntimeBoot);
    if (!liveRuntimeBootResult) {
      throw conversationRuntimeUnavailableError();
    }
    return liveRuntimeBootResult;
  };
  if (
    conversationRuntimeManager &&
    conversationRuntimeActivity &&
    deps.liveConversationWorkspace
  ) {
    const deletionJournal = new StandaloneDeletionJournal(
      path.resolve(
        deps.liveDiscoveryStableBaseDir ?? getStableLiveDiscoveryBaseDir(),
      ),
    );
    standaloneSessionService = new StandaloneSessionService({
      daemonLog,
      exportChannel,
      ensureRuntime: async (resident) => {
        if (!resident) return ensureConversationRuntimeWithLifecycle();
        await serveAppLifecycle.awaitBootAdmission();
        if (liveCoordinatorSealed || resident !== liveRuntimeBootResult) {
          throw conversationRuntimeUnavailableError();
        }
        return conversationRuntimeManager.assertCurrent(resident);
      },
      assertRuntimeCurrent: (runtime) => {
        conversationRuntimeManager.assertCurrent(runtime);
      },
      quarantineRuntime: (runtime) =>
        conversationRuntimeManager.quarantine(
          runtime,
          'standalone_session_containment_failed',
        ),
      runRuntimeActivity: (_runtime, operation) =>
        conversationRuntimeActivity.run(operation),
      workspace: deps.liveConversationWorkspace,
      deletionJournal,
      lifecycle: archiveCoordinator,
      requestedSessionIdAdmission,
      hasForeignSessionOwner: async (runtime, sessionId) => {
        for (const candidate of new Set(getSessionBridges())) {
          if (candidate === runtime.bridge) continue;
          try {
            candidate.getSessionSummary(sessionId);
            return true;
          } catch (error) {
            if (error instanceof SessionNotFoundError) continue;
            throw error;
          }
        }
        for (const candidate of workspaceRegistry.listManaged()) {
          if (candidate === runtime) continue;
          if (
            await requestedSessionIdPersistenceExists(
              createWorkspaceRuntimeSessionService(candidate),
              sessionId,
            )
          ) {
            return true;
          }
        }
        return false;
      },
      invalidateSessionListCache: (runtime) =>
        invalidateWorkspaceSessionListCache({
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          workspaceCwd: runtime.workspaceCwd,
          archiveStates: ['active', 'archived'],
        }),
    });
    (
      app.locals as {
        standaloneSessionService?: StandaloneSessionService;
      }
    ).standaloneSessionService = standaloneSessionService;
    serveAppLifecycle.addAppDrain(async () => {
      await conversationRuntimeActivity.sealAndWait();
      standaloneSessionService?.disposeDirectoryPins();
    });
  }
  const verifyLiveAppshotChannel = (): Promise<void> => {
    if (liveAppshotChannelPromise) return liveAppshotChannelPromise;
    const pending = ensureConversationRuntimeWithLifecycle()
      .then(() => {
        if (!liveCoordinatorSealed) {
          liveCoordinator.setAppshotReadiness({ state: 'ready' });
        }
      })
      .catch(() => {
        if (!liveCoordinatorSealed) {
          liveCoordinator.setAppshotReadiness({
            state: 'unavailable',
            message: 'The dedicated Live Appshot channel is unavailable.',
          });
        }
      })
      .finally(() => {
        if (liveAppshotChannelPromise === pending) {
          liveAppshotChannelPromise = undefined;
        }
      });
    liveAppshotChannelPromise = pending;
    return pending;
  };
  const liveTaskService = new LiveTaskService({
    workspaceRegistry,
    ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    materializeConversationDirectory: async (sessionId) => {
      const conversationWorkspace = deps.liveConversationWorkspace;
      if (!conversationWorkspace) {
        throw new Error('Live conversation workspace is unavailable.');
      }
      return conversationWorkspace.materializeConversationDirectory(sessionId);
    },
  });
  const liveSessionCoordinator =
    deps.liveSessionCoordinator ??
    new LiveSessionCoordinator({
      host: liveCoordinator,
      ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
      workspaceRegistry,
      getProviderCredential: resolveLiveCredential,
      materializeConversationDirectory: async (sessionId) => {
        const conversationWorkspace = deps.liveConversationWorkspace;
        if (!conversationWorkspace) {
          throw new Error('Live conversation workspace is unavailable.');
        }
        return conversationWorkspace.materializeConversationDirectory(
          sessionId,
        );
      },
      discardEmptyConversationDirectory: async (sessionId) => {
        const conversationWorkspace = deps.liveConversationWorkspace;
        if (!conversationWorkspace) return false;
        return conversationWorkspace.discardEmptyConversationDirectory(
          sessionId,
        );
      },
      interruptTaskWaits: (callerSessionId) =>
        liveTaskService.interruptWait(callerSessionId),
    });
  liveCoordinator.setHandlers({
    beforeStart: async () => {
      await ensureConversationRuntimeWithLifecycle();
      await publishLiveVoiceEnabled(true);
      await assertLiveDiscoveryPublisher(stableLiveDiscoveryBaseDir, {
        pid: process.pid,
        instanceNonce: liveCoordinator.daemonInstanceNonce,
      });
    },
    onHostReady: () => {
      if (!liveVoiceEnabled) return;
      void verifyLiveAppshotChannel();
    },
    onStart: (call) => liveSessionCoordinator.start(call),
    onStop: (call) => liveSessionCoordinator.stop(call),
    onInputAudio: (call) => liveSessionCoordinator.pushAudio(call),
    onScreenFeed: (message) => liveSessionCoordinator.handleScreenFeed(message),
  });
  const publishLiveVoiceEnabled = async (enabled: boolean): Promise<void> => {
    const updateDiscovery = (
      app.locals as {
        setLiveDiscoveryEnabled?: (enabled: boolean) => Promise<void>;
      }
    ).setLiveDiscoveryEnabled;
    if (!updateDiscovery) return;
    await updateDiscovery(enabled).catch((error) => {
      daemonLog?.warn(
        `failed to update Live Host discovery: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  };
  const setLiveVoiceEnabled = async (enabled: boolean): Promise<void> => {
    if (enabled && !liveVoiceSurfaceAvailable) {
      throw new Error('Live Voice is available only in WebShell on macOS.');
    }
    if (enabled === liveVoiceEnabled) return;
    if (enabled) {
      await ensureConversationRuntimeWithLifecycle();
      liveVoiceEnabled = true;
      (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = true;
      liveCoordinator.setAppshotReadiness({
        state: 'checking',
        message: 'Checking the dedicated Live Appshot channel.',
      });
      invalidateServeFeaturesCache();
      await publishLiveVoiceEnabled(true);
      void verifyLiveAppshotChannel();
      return;
    }
    liveVoiceEnabled = false;
    (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = false;
    invalidateServeFeaturesCache();
    try {
      await liveCoordinator.deactivate();
    } catch (error) {
      liveVoiceEnabled = true;
      (app.locals as { liveVoiceEnabled?: boolean }).liveVoiceEnabled = true;
      invalidateServeFeaturesCache();
      throw error;
    }
    liveCoordinator.setAppshotReadiness({
      state: 'unavailable',
      message: 'The Live Appshot channel is unavailable.',
    });
    await publishLiveVoiceEnabled(false);
  };
  (
    app.locals as {
      setLiveVoiceEnabled?: (enabled: boolean) => Promise<void>;
    }
  ).setLiveVoiceEnabled = setLiveVoiceEnabled;
  (
    app.locals as {
      liveCoordinator?: LiveHostCoordinator;
      liveSessionCoordinator?: LiveSessionCoordinator;
      stopLiveCoordinator?: () => void;
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).liveCoordinator = liveCoordinator;
  (
    app.locals as {
      liveCoordinator?: LiveHostCoordinator;
      liveSessionCoordinator?: LiveSessionCoordinator;
      stopLiveCoordinator?: () => void;
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).liveSessionCoordinator = liveSessionCoordinator;
  let liveCoordinatorStopped = false;
  const stopLiveCoordinator = () => {
    liveCoordinatorSealed = true;
    if (liveCoordinatorStopped) return;
    liveCoordinatorStopped = true;
    if (liveBoundRuntime) clearLiveRuntimeHandlers(liveBoundRuntime);
    liveSessionCoordinator.dispose();
    liveCoordinator.dispose();
  };
  (
    app.locals as {
      stopLiveCoordinator?: () => void;
    }
  ).stopLiveCoordinator = stopLiveCoordinator;
  (
    app.locals as {
      sealAndWaitLiveCoordinator?: () => Promise<void>;
    }
  ).sealAndWaitLiveCoordinator = async () => {
    stopLiveCoordinator();
    await Promise.all([
      liveBindingPromise?.catch(() => undefined),
      liveAppshotChannelPromise?.catch(() => undefined),
    ]);
  };
  if (deps.workspaceTrustHotReloadAvailable === true) {
    (app.locals as { fsFactory?: WorkspaceFileSystemFactory }).fsFactory =
      primaryRouteFileSystemFactory;
  }
  const workspaceGitState = new WorkspaceGitState();
  const ownedStandbyPools =
    !sandboxed && deps.worktreeStandbyPools === undefined
      ? createServeWorktreeStandbyPools({
          residentDaemon: manageScheduledTaskSessions,
          getLoadAdmissionSnapshot: healthMonitors.getLoadAdmissionSnapshot,
          getDiskSpaceSnapshot: healthMonitors.getDiskSpaceSnapshot,
        })
      : undefined;
  const worktreeStandbyPools = sandboxed
    ? undefined
    : (deps.worktreeStandbyPools ?? ownedStandbyPools);
  const gitStateLocals = app.locals as {
    stopWorkspaceGitState?: () => void;
    stopWorkspaceGitStateForWorkspace?: (workspaceCwd: string) => void;
    stopWorktreeStandbyPoolsForWorkspace?: (
      workspaceCwd: string,
    ) => Promise<void>;
  };
  gitStateLocals.stopWorkspaceGitState = () => workspaceGitState.dispose();
  gitStateLocals.stopWorkspaceGitStateForWorkspace = (workspaceCwd) =>
    workspaceGitState.disposeWorkspace(workspaceCwd);
  gitStateLocals.stopWorktreeStandbyPoolsForWorkspace = (workspaceCwd) =>
    worktreeStandbyPools?.disposeWorkspace(workspaceCwd) ?? Promise.resolve();
  const workspaceQualifiedAcpEnabled = acpHttpEnabledAtBoot;

  // Order matters: rejection guards (CORS / Host allowlist / bearer auth)
  // run BEFORE the JSON body parser. Otherwise an unauthenticated POST
  // gets a full 10MB `JSON.parse` before the 401 fires — a trivially
  // amplified CPU/memory cost from any wrong-token client.
  //
  // The allowlist middleware owns both halves of the policy (matched → CORS
  // headers + pass-through or 204 preflight; unmatched → 403). It is now
  // installed unconditionally: with an empty allowlist every non-null
  // Origin-bearing request gets the runtime wall's readable 403 envelope
  // (`code: cors_origin_denied` plus the echoed `Access-Control-Allow-Origin`
  // and `Vary: Origin`), the same envelope as any unmatched origin. The
  // bootstrap `denyBrowserOriginCors` wall stays bare. One middleware to
  // reason about instead of two interchangeable ones.
  // Pattern parsing and tokenless embedded-caller restrictions run before
  // bridge construction so invalid origins reject before allocating a monitor.
  // One CORS middleware for both deployments, over a set that can change.
  // With no `--allow-origin` an empty allowlist rejects every non-null
  // Origin with that runtime envelope (not the bootstrap wall's bare body),
  // but the set behind it can now gain the LAN origin while Local Control is
  // on and lose it again on disable. Re-registering middleware at that point
  // is not an option: Express fixes middleware order when the app is built.
  const originAllowlist = new MutableOriginAllowlist(parsedAllowOrigins);
  const primaryOrigins =
    !isLoopbackBind(opts.hostname) && authConfigured
      ? new PrimaryOriginApprovalManager({
          originAllowlist,
          staticOrigins: opts.allowOrigins ?? [],
          policyOrigins: deps.policyAllowedOrigins ?? [],
          initialOrigins: deps.persistedAllowedOrigins ?? [],
          rejectedTracker: deps.rejectedTracker,
          environment: deps.daemonEnv,
          persist: deps.persistAllowedOrigins,
        })
      : undefined;
  const credentials = new CredentialStore(
    opts.token,
    deps.remoteOAuth?.authenticator,
  );
  const authenticate = bearerAuth(credentials);
  const rateLimiter = installRateLimiter(app, opts, daemonLog, {
    mount: false,
    workspaceQualifiedAcpEnabled,
  });

  // Access logging and trace-id capture sit ahead of the origin wall and the
  // same-origin credential check so their 403/401 short-circuits are recorded
  // like every other reject (the pre-change chain logged them because
  // bearerAuth ran below the access log). The access log excludes the exact
  // paths GET /health and POST */heartbeat before attaching its finish
  // logger, so those liveness probes stay unlogged at any mount position
  // (HEAD /health and GET /health/ are logged like any request); wall
  // rejects on those exempt paths are likewise not logged. Capture the
  // caller trace id BEFORE authenticate / rate limiter / body parser: those
  // layers short-circuit (401/429/400) before the telemetry middleware ever
  // runs, and the access log still needs the captured id to join their log
  // lines (and 404s) with the caller's trace.
  installAccessLogMiddleware(app, daemonLog);
  app.use(daemonInboundTraceIdCaptureMiddleware);

  // The loopback Host allowlist stays ahead of the pre-auth health routes so
  // the DNS-rebinding defense covers them. On non-loopback binds only the
  // PRIMARY gate is a pass-through (the bearer gate authenticates there);
  // the Local Control listener keeps its own Host gate whatever the primary
  // bind is.
  app.use(hostAllowlist(opts.hostname, getPort));
  installInFlightTrackingMiddleware(
    app,
    deps.inFlightTracker,
    (req) => resolveDaemonTelemetryRoute(req)?.route,
  );

  installRemoteSelfOriginMiddleware(
    app,
    opts.hostname,
    authConfigured ? credentials : undefined,
  );
  app.use(
    allowOriginCors(
      originAllowlist,
      deps.managedLocalWeb || primaryOrigins
        ? {
            ...(deps.managedLocalWeb ? { includeAcpHeaders: true } : {}),
            ...(primaryOrigins
              ? {
                  onPrimaryRejectedOrigin: (origin) =>
                    primaryOrigins.recordRejectedOrigin(origin),
                }
              : {}),
          }
        : undefined,
    ),
  );
  if (opts.profile === 'hosted-harness') {
    const poolEnabled =
      process.env['QWEN_HOSTED_HARNESS_INSTANCE_ID'] !== undefined;
    app.use((req, res, next) => {
      if (
        req.path === '/health' ||
        req.path === '/capabilities' ||
        req.path === '/session' ||
        req.path === '/side-queries' ||
        req.path.startsWith('/side-queries/') ||
        req.path.startsWith(`${HOSTED_PACKAGE_PREPARATION_PREFIX}/`) ||
        req.path.startsWith(`${HOSTED_SESSION_IMPORT_PREFIX}/`) ||
        (poolEnabled && req.path.startsWith('/internal/hosted-harness/v1/')) ||
        req.path.startsWith('/session/')
      )
        next();
      else res.sendStatus(404);
    });
  }

  // Pre-auth health sits below the origin wall so matched cross-origin health
  // probes carry CORS headers. It stays unlogged (path-exempt above), so the
  // position costs nothing in log volume.
  const healthRoutes = createHealthRoutes({
    opts,
    workspaceRegistry,
    getStreamOccupancy: getSseOccupancy,
    sseAdmissionCaps,
    getRateLimiter: () => rateLimiter,
  });
  const exposeHealthPreAuth = mountPreAuthHealthRoute(
    app,
    healthRoutes,
    authenticate,
    deps.remoteOAuth,
  );

  // Serve the Web Shell static assets (/ and /assets) BEFORE bearerAuth. The
  // static shell carries no secrets and a browser cannot attach an
  // Authorization header to a `<script src>` subresource or an address-bar
  // navigation, so gating it would just break the UI. The front end attaches
  // a configured bearer via getDaemonAuthHeaders; token-less trusted-loopback
  // calls use listener authority. The SPA deep-link fallback is registered
  // LATER (after all API routes, see mountWebShellSpaFallback) so API routes
  // win over the shell. Exact `/session/:id` document navigations are
  // mounted here too because a browser refresh cannot attach the bearer header
  // before the shell loads. The assets dir is resolved by the caller
  // (runQwenServe) and injected via deps.webShellDir; `--no-web` sets
  // opts.serveWebShell=false to opt out.
  const webShellDir =
    opts.serveWebShell !== false ? deps.webShellDir : undefined;
  // Extension origins (chrome-extension://…) explicitly allowed via
  // --allow-origin may frame the Web Shell so the extension can host the UI in
  // a Chrome side panel (issue #5626). All other origins still get
  // frame-ancestors 'none' + X-Frame-Options: DENY.
  const webShellFrameAncestors =
    opts.allowOrigins && opts.allowOrigins.length > 0
      ? [...parseAllowOriginPatterns(opts.allowOrigins).origins].filter(
          (o) =>
            o.startsWith('chrome-extension://') ||
            o.startsWith('moz-extension://'),
        )
      : [];
  if (webShellDir) {
    mountWebShellAssets(
      app,
      webShellDir,
      webShellFrameAncestors,
      !sandboxed && opts.clientMcpOverWs === true,
      deps.managedLocalWeb !== undefined,
    );
    const mcpAppSandboxHandle = mountLazyRoutes(app, {
      match: (req) => !sandboxed && /^\/mcp-app-sandbox\/?$/i.test(req.path),
      register: async (r) =>
        (await import('./mcp-app-sandbox.js')).mountMcpAppSandbox(
          r,
          (origin, req) => {
            if (originAllowlist.allows(origin)) return true;
            if (!opts.token || listenerIdentityOf(req).kind !== 'primary')
              return false;
            const scheme =
              req.socket instanceof TLSSocket && req.socket.encrypted
                ? 'https'
                : 'http';
            return origin === new URL(`${scheme}://${req.headers.host}`).origin;
          },
        ),
    });
    (app.locals as { stopMcpAppSandbox?: () => void }).stopMcpAppSandbox =
      mcpAppSandboxHandle.stopSync;
  }

  if (!sandboxed && deps.enqueueChannelWebhookTask) {
    let channelWebhookConfigVersion = -1;
    let channelWebhookConfigs: Record<
      string,
      { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }
    > = {};
    const refreshChannelWebhookConfigs = () => {
      const version = deps.getChannelWebhookConfigVersion?.() ?? 0;
      try {
        // A mutable manager must provide committed routing explicitly;
        // falling back to every primary-workspace webhook would keep old
        // secrets active after DELETE or a failed replacement.
        const sources =
          deps.getChannelWebhookConfigSources?.() ??
          (deps.getChannelWorkerControl
            ? []
            : (deps.channelWebhookConfigSources ?? [
                { workspaceCwd: primaryBoundWorkspace },
              ]));
        channelWebhookConfigs = loadServeChannelWebhookConfigs(sources);
        channelWebhookConfigVersion = version;
      } catch (error) {
        channelWebhookConfigs = {};
        daemonLog?.warn(
          `failed to refresh channel webhook configuration: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };
    deps.registerChannelWebhookConfigRefresh?.(refreshChannelWebhookConfigs);
    registerChannelWebhookRoutes(app, {
      getChannelsConfig: () => {
        const version = deps.getChannelWebhookConfigVersion?.() ?? 0;
        if (channelWebhookConfigVersion !== version) {
          refreshChannelWebhookConfigs();
        }
        return channelWebhookConfigs;
      },
      safeBody,
      enqueueWebhookTask: deps.enqueueChannelWebhookTask,
      rateLimiter,
      daemonLog,
    });
  }

  // External scheduled-task webhook triggers sit ahead of `bearerAuth` because
  // callers authenticate with per-task secrets rather than the daemon operator
  // token; both surfaces share one per-task guard.
  mountScheduledTaskWebhookTriggerRoutes(app, {
    sandboxed,
    profile: opts.profile,
    primaryBoundWorkspace,
    primaryBridge,
    manageScheduledTaskSessions: deps.manageScheduledTaskSessions,
    workspaceRegistry,
    cleanupSession,
    conversationRuntimeActivity,
    rateLimiter,
    daemonLog,
  });

  let agentHostRateLimiter: RateLimiterInstance | undefined;
  // `session_send` relay for agent turns this daemon runs as a Host. Before
  // the bearer gate: the MCP child holds only a per-run token, and the route
  // answers loopback peers only. Mounted whatever the collaboration flag
  // says, like the rest of being a runtime.
  if (!sandboxed) {
    registerAgentHostRelayRoutes(app, {
      hostname: opts.hostname,
      getPort,
      tls: Boolean(opts.tlsCert && opts.tlsKey),
    });
  }
  // The URL this daemon's own loopback-only routes are reached on, for the
  // `session_send` MCP child of an agent this daemon runs (read lazily: the
  // port is 0 until `listen()` resolves).
  const daemonLoopbackBaseUrl = () =>
    relayBaseUrl({
      hostname: opts.hostname,
      port: getPort(),
      tls: Boolean(opts.tlsCert && opts.tlsKey),
    });

  if (!sandboxed && anyAgentCollaborationEnabled()) {
    const a2aPathRe = new RegExp(
      `^\\/(?:${A2A_AGENT_CARD_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|a2a\\/v1)(?:\\/|$)`,
      'i',
    );
    mountLazyRoutes(app, {
      match: (req) => a2aPathRe.test(req.path),
      register: async (r) =>
        (await import('./routes/a2a.js')).registerA2ATransportRoutes(
          r,
          workspaceRegistry,
          rateLimiter,
          isAgentCollaborationEnabledFor,
        ),
    });
    // Host traffic (events every 250 ms per turn, heartbeats, polls) gets
    // its own budget per authenticated Host instead of the general `read`
    // tier; same opt-in as the general limiter.
    agentHostRateLimiter = rateLimiter
      ? createRateLimiter({
          tiers: {
            prompt: AGENT_HOST_RATE_LIMIT,
            mutation: AGENT_HOST_RATE_LIMIT,
            read: AGENT_HOST_RATE_LIMIT,
          },
          hostname: opts.hostname,
        })
      : undefined;
    registerAgentHostTransportRoutes(
      app,
      workspaceRegistry,
      rateLimiter,
      isAgentCollaborationEnabledFor,
      agentHostRateLimiter,
    );
    // `session_send` from a local session agent's MCP child: per-binding
    // token, loopback peers only, so it sits before the daemon bearer gate.
    registerSessionAgentSendRoute(app, {
      workspaceRegistry,
      isAgentCollaborationEnabledFor,
      ...(rateLimiter ? { rateLimiter } : {}),
    });
  }

  // Before the bearer gate. Each protocol accepts only its own link grants.
  if (!sandboxed && deps.subSessionWorkspaces) {
    const subSessionWorkspaces = deps.subSessionWorkspaces;
    mountLazyRoutes(app, {
      match: (req) => /^\/daemon-link(?:\/|$)/i.test(req.path),
      register: async (router) => {
        const [
          { registerDaemonLinkRoutes },
          {
            createDaemonLinkGrantAuthenticator,
            daemonLinkGrantsPath,
            sessionTransferGrantsPath,
          },
        ] = await Promise.all([
          import('./routes/daemon-link.js'),
          import('./daemon-link-grants.js'),
        ]);
        const binding = () => ({
          port: getPort(),
          hostname: opts.hostname,
          primaryWorkspace: boundWorkspace,
        });
        const linkDeps = {
          workspaceRegistry,
          ...(rateLimiter ? { rateLimiter } : {}),
          ...(deps.isChannelControlDraining
            ? { isDaemonDraining: deps.isChannelControlDraining }
            : {}),
        };
        registerDaemonLinkRoutes(router, {
          ...linkDeps,
          authenticator: createDaemonLinkGrantAuthenticator(() =>
            daemonLinkGrantsPath(binding()),
          ),
          workspaces: subSessionWorkspaces,
          sseAdmissionCaps,
        });
        if (opts.profile !== 'hosted-harness' && !deps.managedLocalWeb) {
          const { registerTransferReceiver } = await import(
            './session-portability/receive-transfer.js'
          );
          registerTransferReceiver(router, {
            ...linkDeps,
            authenticator: createDaemonLinkGrantAuthenticator(() =>
              sessionTransferGrantsPath(binding()),
            ),
            archiveCoordinator,
            requestedSessionIdAdmission,
          });
        }
      },
    });
  }

  mountAuthGateAndHealth({
    app,
    webShellDir,
    credentials,
    hostname: opts.hostname,
    rateLimiter,
    remoteOAuth: deps.remoteOAuth,
    daemonLog,
    authenticate,
    exposeHealthPreAuth,
    healthRoutes,
  });

  if (deps.managedLocalWeb) {
    app.use(
      [
        '/managed/boot',
        '/managed/acp',
        '/managed/local',
        '/managed/local/ops',
        '/managed/local/telemetry',
        '/managed/local-assets',
        '/api/agent',
        '/v1/agents',
      ],
      (req, res, next) => {
        if (listenerIdentityOf(req).kind !== 'primary') {
          res.status(403).json({ error: 'primary_listener_required' });
          return;
        }
        next();
      },
    );
    mountManagedLocalWeb(app, {
      ...deps.managedLocalWeb,
      resolveTrustedWorkspaceCwd: (cwd) => {
        const entry = workspaceRegistry.getEntryByWorkspaceCwd(
          path.resolve(cwd),
        );
        return entry?.state === 'active' && entry.current?.runtime.trusted
          ? entry.current.runtime.workspaceCwd
          : null;
      },
    });
    mountManagedLocalDiagnostics(app, deps.managedLocalWeb);
    mountManagedLocalTelemetry(app, deps.managedLocalWeb);
  }

  installJsonBodyParser(app);

  // Gzip JSON API responses for clients that negotiate it (#6181). Mounted
  // after authenticate + rate limiter on purpose: auth/rate-limit rejections
  // are tiny bodies from (possibly unauthenticated) callers and must not pay
  // a compression tax. Web Shell session loads stream multi-megabyte
  // transcript JSON — the wrapper compresses those while leaving SSE, static
  // assets, and attachment downloads untouched (see gzip-response.ts).
  app.use(gzipJsonResponses());

  if (deps.managedLocalWeb) {
    mountManagedLocalForkRoutes(app, {
      managedLocalWeb: deps.managedLocalWeb,
      workspaceRegistry,
      isPrimaryWorkspaceTrusted,
    });
  }

  const hostedHarness =
    opts.profile === 'hosted-harness'
      ? createHostedHarnessContract(opts.hostedHarnessCapabilityDigest!)
      : undefined;
  if (webShellDir && !hostedHarness) {
    const previewBridgeHandle = mountLazyRoutes(app, {
      match: (req) =>
        /^\/api\/preview-bridge\/sessions(?:\/[^/]+)?\/?$/i.test(req.path),
      register: async (r) =>
        (await import('./preview-bridge.js')).mountPreviewBridge(r, {
          getDaemonPort: getPort,
        }),
    });
    (app.locals as { stopPreviewBridge?: () => void }).stopPreviewBridge =
      previewBridgeHandle.stopSync;
  }
  // Ahead of the Hosted routes: they answer before anything mounted below, and
  // a Hosted turn takes its trace parent from this request span.
  app.use(
    daemonTelemetryMiddleware(
      createDaemonTelemetryWorkspaceResolver(
        workspaceRegistry,
        primaryBoundWorkspace,
      ),
      deps.recordDaemonRequest,
    ),
  );
  installHostedHarnessContractMiddleware(app, hostedHarness);
  installServeExecutionSandboxMiddleware(app, deps.executionSandbox);
  let stopHostedPackagePreparation: (() => Promise<void>) | undefined;
  let stopHostedSessionImport: (() => Promise<void>) | undefined;
  let stopHostedWorkPoll: (() => Promise<void>) | undefined;
  let drainHostedHarness: (() => Promise<void>) | undefined;
  if (hostedHarness) {
    const mounted = mountHostedHarnessRoutes(
      app,
      {
        hostedHarness,
        opts,
        getPort,
        primaryBoundWorkspace,
        configuredWorkUrl: process.env[HOSTED_HARNESS_WORK_URL_ENV],
        sseAdmissionCaps,
        daemonLog,
      },
      deps.mountHostedHarnessSubsystem,
    );
    stopHostedPackagePreparation = mounted.stopHostedPackagePreparation;
    stopHostedSessionImport = mounted.stopHostedSessionImport;
    stopHostedWorkPoll = mounted.stopHostedWorkPoll;
    drainHostedHarness = mounted.drainHostedHarness;
  }

  if (opts.clientMcpOverWs === true) {
    app.post('/desktop-relay/credential', (req, res) => {
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(403).json({ error: 'primary_listener_required' });
        return;
      }
      const body = req.body as unknown;
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const { sessionId, workspace } = body as Record<string, unknown>;
      if (
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        sessionId.length > 4_096
      ) {
        res.status(400).json({ error: 'invalid_session_id' });
        return;
      }

      let acpPath = '/acp';
      if (workspace !== undefined) {
        if (
          workspace === null ||
          typeof workspace !== 'object' ||
          Array.isArray(workspace)
        ) {
          res.status(400).json({ error: 'invalid_workspace' });
          return;
        }
        const selector = workspace as Record<string, unknown>;
        if (
          (selector['kind'] !== 'id' && selector['kind'] !== 'cwd') ||
          typeof selector['value'] !== 'string' ||
          selector['value'].length === 0 ||
          selector['value'].length > 4_096
        ) {
          res.status(400).json({ error: 'invalid_workspace' });
          return;
        }
        acpPath = `/workspaces/${encodeURIComponent(selector['value'])}/acp`;
      }

      const credential = credentials.createDesktopRelayCredential({
        acpPath,
        sessionId,
      });
      res.setHeader('Cache-Control', 'no-store');
      if (!credential) {
        res.status(429).json({ error: 'credential_limit' });
        return;
      }
      res.json({ credential });
    });
  }

  // Mutation-route gate factory. Trusted primary loopback requests have
  // operator authority; strict routes otherwise require verified credentials.
  const mutate = createMutationGate({
    tokenConfigured: authConfigured,
    requireAuth: opts.requireAuth === true,
    trustedLoopbackMode,
  });
  registerRemoteOAuthSessionRoutes(app, deps.remoteOAuth, {
    strictMutationGate: mutate({ strict: true }),
    daemonLog,
  });

  const buildWorkspaceCtx = createBuildWorkspaceCtx(primaryBoundWorkspace);
  registerSshWorkspaceBoundary(app, workspaceRegistry);
  const syncModelProvidersRuntime = async (
    route: string,
    writeScope?: SettingScope,
  ): Promise<ServeModelProviderRuntimeSyncResult> => {
    const trusted = isPrimaryWorkspaceTrusted();
    const settings = loadSettings(primaryBoundWorkspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !trusted,
      workspaceTrusted: trusted,
      preserveInvalidWorkspaceSettings: true,
    });
    const scope =
      writeScope ?? getModelProvidersOwnerScope(settings) ?? SettingScope.User;
    const primaryContext = buildWorkspaceCtx(route);
    const secondaryRuntimes =
      scope === SettingScope.User
        ? workspaceRegistry.listAll().filter((runtime) => !runtime.primary)
        : [];
    const [primaryResult, ...secondaryResults] = await Promise.allSettled([
      primaryWorkspace.reloadModelProviders(primaryContext),
      ...secondaryRuntimes.map((runtime) =>
        runtime.workspaceService.reloadModelProviders({
          ...primaryContext,
          workspaceCwd: runtime.workspaceCwd,
        }),
      ),
    ]);

    if (primaryResult.status === 'rejected') throw primaryResult.reason;
    if (
      primaryResult.value.status === 'failed' ||
      secondaryResults.some(
        (result) =>
          result.status === 'rejected' || result.value.status === 'failed',
      )
    ) {
      return { status: 'failed' };
    }
    if (
      primaryResult.value.status === 'applied' ||
      secondaryResults.some(
        (result) =>
          result.status === 'fulfilled' && result.value.status === 'applied',
      )
    ) {
      return { status: 'applied' };
    }
    return { status: 'deferred' };
  };

  const acpHandleRef: { current?: AcpHttpHandle } = {};
  const workspaceRememberLane = new WorkspaceRememberTaskLane(
    primaryBridge,
    primaryBoundWorkspace,
  );

  // Plan C CDP tunnel (issue #5626): process-scoped registry pairing the
  // extension `/acp` connection with the `/cdp` puppeteer endpoint. Inert until
  // both ends connect (gated by `cdpTunnelOverWs`).
  const cdpTunnelRegistry =
    opts.cdpTunnelOverWs === true ? new CdpTunnelRegistry() : undefined;

  registerDaemonControlRoutes(app, {
    hostedHarness: Boolean(hostedHarness),
    isPrimaryWorkspaceTrusted,
    restartForUpdate: deps.restartForUpdate,
    daemonUpdateManualOnlyInstructions: deps.daemonUpdateManualOnlyInstructions,
    mutate,
    serveAppLifecycle,
    startInbox: enableInbox,
    opts,
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspaceRegistry,
    workspace: primaryWorkspace,
    daemonLog,
    startup: deps.startup,
    qwenCodeVersion: deps.qwenCodeVersion,
    getAcpHandle: () => acpHandleRef.current,
    getRateLimiter: () => rateLimiter,
    getRestSseActive: getActiveSseCount,
    getStreamOccupancy: getSseOccupancy,
    currentServeFeatures,
    getSupportedDeviceFlowProviders,
    deviceFlowRegistry,
    sessionShellCommandEnabled,
    oauthEnabled: deps.remoteOAuth !== undefined,
    getOAuthSecurityIssues: deps.remoteOAuth
      ? () => deps.remoteOAuth!.alertMonitor.toDaemonIssues()
      : undefined,
    getChannelWorkerSnapshot: deps.getChannelWorkerSnapshot,
    getChannelWorkerSnapshots: deps.getChannelWorkerSnapshots,
    getChannelRestoreFailures: deps.getChannelRestoreFailures,
    maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
    getPerfSnapshot: deps.getPerfSnapshot,
    getMetricsSeries: deps.getMetricsSeries,
    getSlowRoutes: deps.getSlowRoutes,
    getTurnTiming: deps.getTurnTiming,
    getTotalSessionAdmissionSnapshot:
      deps.getTotalSessionAdmissionSnapshot ?? totalSessionAdmission?.snapshot,
    getLoadAdmissionSnapshot: healthMonitors.getLoadAdmissionSnapshot,
    getHostMemorySnapshot: healthMonitors.getHostMemorySnapshot,
    getDiskSpaceSnapshot: healthMonitors.getDiskSpaceSnapshot,
    getHostResourceLimitsSnapshot: healthMonitors.getHostResourceLimitsSnapshot,
    getChildHeapPolicySnapshot: deps.managedChildProcesses
      ? () => deps.managedChildProcesses!.policy.snapshot()
      : deps.getChildHeapPolicySnapshot,
    getCommittedAcpChildCount: deps.managedChildProcesses
      ? () => deps.managedChildProcesses!.registry.committedProcessCount
      : undefined,
    childAdmissionEnforced:
      deps.managedChildProcesses?.policy.snapshot().mode === 'admit' ||
      deps.managedChildProcesses?.policy.snapshot().mode === 'enforce',
  });
  registerDaemonModelHealthRoutes(app, {
    tracker: deps.modelRouteHealthTracker ?? new ModelRouteHealthTracker(),
    mutate,
    trustedLoopbackMode,
    resolveConfiguredProviderHealthTargets:
      deps.resolveConfiguredProviderHealthTargets ??
      (() => {
        try {
          return collectConfiguredProviderHealthTargetsFromSettings(
            loadLiveSettings(),
            daemonEnvAtBoot,
          );
        } catch {
          return [];
        }
      }),
  });

  const inbox = app.locals['daemonInbox'] as DaemonInbox | undefined;
  if (inbox) {
    const auditFilePath = resolveInboxAuditFilePath(
      workspaceRegistry,
      opts.port,
    );
    const shared = {
      runtimeToken: opts.token,
      strictGate: mutate({ strict: true }),
      registry: workspaceRegistry,
      config: () => {
        const live = loadLiveSettings();
        const { modelProviders, providerProtocol, fastModel } = live;
        const env = deps.modelSelectionBaseEnv ?? daemonEnvAtBoot;
        return {
          modelProviders,
          providerProtocol,
          ...(typeof fastModel === 'string' ? { fastModel } : {}),
          env,
          restrictedModelFingerprint: restrictedModelFingerprint(live, env),
        };
      },
    };
    const inboxAgentHandle = registerInboxAgentRoutes(app, {
      ...shared,
      events: inbox.current,
      executorDeps: createInboxRuntimeExecutorDeps({
        workspaceRegistry,
        archiveCoordinator,
        requestedSessionIdAdmission,
        isClosing: () => runtimeStopsClosing,
        events: inbox.current,
        daemonLog,
        promptDeadlineMs: opts.promptDeadlineMs,
        auditFilePath,
        ...(deps.repairModelRouter
          ? { repairModelRouter: deps.repairModelRouter }
          : {}),
      }),
      autopilot: {
        initialConfig: liveSettingsAtBoot?.serve?.inboxAutopilot,
        getConfig: () => loadLiveSettings().serve?.inboxAutopilot,
        ...(deps.persistSetting
          ? {
              persistEnabled: async (enabled: boolean) => {
                await deps.persistSetting!(
                  primaryBoundWorkspace,
                  SettingScope.User,
                  'serve.inboxAutopilot.enabled',
                  enabled,
                  undefined,
                  { throwOnWriteFailure: true },
                );
              },
            }
          : {}),
        isClosing: () => runtimeStopsClosing,
        onLog: (message) => daemonLog?.info(message),
      },
    });
    if (manageScheduledTaskSessions && opts.profile !== 'hosted-harness') {
      mountDaemonInboxAgent({
        app,
        lifecycle: serveAppLifecycle,
        shared,
        inbox,
        auditFilePath,
        executor: inboxAgentHandle.executor,
        adapters: deps.inboxAgentAdapters,
        isClosing: () => runtimeStopsClosing,
        requestedSessionIdAdmission,
        userSettings: readRestrictedModelSettings,
        bootLayers: loadedSettingsAtBoot,
        env: deps.modelSelectionBaseEnv ?? daemonEnvAtBoot,
      });
    }
    serveAppLifecycle.addAppDrain(inboxAgentHandle.stop);
  }

  if (conversationRuntimeManager) {
    app.use('/capabilities', (_req, _res, next) => {
      const boot = serveAppLifecycle.getBootPromise();
      if (!boot) {
        next();
        return;
      }
      void boot.then(
        () => next(),
        () => next(),
      );
    });
  }
  const generatedUiRoutesMounted = Boolean(
    webShellDir && !sandboxed && !hostedHarness && !deps.managedLocalWeb,
  );
  const codexDiagnostics =
    !sandboxed && !hostedHarness && isLoopbackBind(opts.hostname)
      ? (req: express.Request, runtime: WorkspaceRuntime) =>
          canDiagnoseCodex(req, runtime, trustedLoopbackMode)
      : undefined;
  if (codexDiagnostics) {
    registerCodexDiagnostics(app, {
      workspaceRegistry,
      mutate,
      allowed: codexDiagnostics,
      daemonEnv,
    });
  }
  const standbyBindStateRef: { current?: StandbyBindStateReader } = {};
  const isStandbyBoundWorkspace = (workspaceCwd: string): boolean =>
    standbyBindStateRef.current?.isBoundWorkspaceCwd(workspaceCwd) === true;
  const isStandbyPinnedWorkspace = (workspaceCwd: string): boolean =>
    standbyBindStateRef.current?.isPinnedWorkspaceCwd(workspaceCwd) === true;

  registerCapabilitiesRoutes(app, {
    codexDiagnostics,
    hostedHarness,
    generatedUiRoutesMounted,
    executionSandboxEnabled: sandboxed,
    standbyOnly: opts.standbyOnly === true,
    isStandbyBoundWorkspace: isStandbyPinnedWorkspace,
    qwenCodeVersion: deps.qwenCodeVersion,
    mode: opts.mode,
    currentServeFeatures,
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    permissionPolicy: primaryBridge.permissionPolicy,
    maxRegisteredWorkspaces,
    maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
    maxSessionsPerWorkspace: opts.maxSessions,
    maxTotalSessions: opts.maxTotalSessions,
    maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession,
    sessionRestoreTimeoutMs,
    languageCodes,
    daemonEnv: daemonEnvAtBoot,
    agentCollaborationEnabledFor: Object.assign(
      (workspaceCwd: string) =>
        agentCollaborationRoutesMounted &&
        isAgentCollaborationEnabledFor(workspaceCwd),
      {
        forPass: (): ((workspaceCwd: string) => boolean) =>
          agentCollaborationRoutesMounted
            ? isAgentCollaborationEnabledFor.forPass()
            : () => false,
      },
    ),
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/brand\/?$/i.test(req.path),
    register: async (r) =>
      (await import('./routes/brand.js')).registerBrandRoutes(r, {
        boundWorkspace: primaryBoundWorkspace,
      }),
  });
  let disposeImageProxy: (() => Promise<void>) | undefined;
  let imageProxyDrained = false;
  serveAppLifecycle.addAppDrain(async () => {
    imageProxyDrained = true;
    await disposeImageProxy?.();
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/image-proxy\/?$/i.test(req.path),
    register: async (r) => {
      disposeImageProxy = (
        await import('./routes/image-proxy.js')
      ).registerImageProxyRoutes(r, {
        env: daemonEnv,
      });
      if (imageProxyDrained) {
        await disposeImageProxy();
      }
    },
  });

  if (liveVoiceSurfaceAvailable) {
    registerLiveRoutes(app, {
      coordinator: liveCoordinator,
      mutate,
      ...(deps.persistSetting
        ? {
            persistShortcut: async (shortcut: string) => {
              const assertGenerationOpen =
                capturePrimaryGenerationAssertion?.() ?? (() => {});
              await deps.persistSetting!(
                primaryBoundWorkspace,
                SettingScope.User,
                'experimental.liveVoice.shortcut',
                shortcut,
                assertGenerationOpen,
              );
            },
          }
        : {}),
    });
    const liveHostInstaller =
      deps.liveHostInstaller ??
      new LiveHostInstaller({ platform: runtimePlatform });
    const liveSetupController = new LiveSetupController({
      loadSettings: loadLiveSettings,
      coordinator: liveCoordinator,
      installer: liveHostInstaller,
      getEnabled: () => liveVoiceEnabled,
      setEnabled: setLiveVoiceEnabled,
      env: daemonEnv,
      nativeHost: liveNativeHostAvailable,
      ...(deps.persistSettings
        ? {
            persistSettings: async (writes) => {
              const assertGenerationOpen =
                capturePrimaryGenerationAssertion?.() ?? (() => {});
              await deps.persistSettings!(
                primaryBoundWorkspace,
                writes,
                assertGenerationOpen,
              );
            },
          }
        : {}),
      ...(deps.validateLiveProviderCredential
        ? {
            validateCredential: deps.validateLiveProviderCredential,
          }
        : {}),
    });
    (
      app.locals as { liveSetupController?: LiveSetupController }
    ).liveSetupController = liveSetupController;
    registerLiveSetupRoutes(app, {
      controller: liveSetupController,
      mutate,
    });
  }

  registerChannelNotifyRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    mutate,
    safeBody,
    deliverChannelMessage: deps.deliverChannelMessage,
  });

  registerWorkspaceStatusRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    sendBridgeError,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedStatusRoutes(app, {
    workspaceRegistry,
    mutate,
    sendBridgeError,
  });
  registerWorkspaceRuntimeStopRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    available: () => runtimeStopReady && !runtimeStopsClosing,
    ownsBridge: (runtime) =>
      deps.managedChildProcesses?.ownsBridge?.(runtime.bridge) ??
      runtime.bridge === defaultBridgeForAdmission,
    getCapacity: () => ({
      committedAcpChildren:
        deps.managedChildProcesses?.registry.committedProcessCount ?? 0,
      maxConcurrentChildren:
        deps.managedChildProcesses?.policy.snapshot().maxConcurrentChildren ??
        null,
    }),
    getActivity: (runtime) =>
      deps.workspaceRuntimeRemoval && acpHandleRef.current
        ? readWorkspaceActivity(
            runtime,
            deps.workspaceRuntimeRemoval.getActivity(runtime),
            acpHandleRef.current.getWorkspaceActivity(runtime.workspaceId),
          )
        : undefined,
    scheduledWorkActive: (runtime) =>
      rehydratingWorkspaces.has(runtime) ||
      scheduledActivity.get(runtime)?.() === true,
    stopKeepalive: (runtime) => {
      (
        app.locals['stopScheduledTaskKeepaliveForWorkspace'] as
          | ((cwd: string) => void)
          | undefined
      )?.(runtime.workspaceCwd);
    },
    startKeepalive: (runtime) => {
      if (!runtimeStopsClosing)
        (
          app.locals['startScheduledTaskKeepaliveForWorkspace'] as
            | ((runtime: WorkspaceRuntime) => void)
            | undefined
        )?.(runtime);
    },
  });
  const isStandbyPrimaryReady = (): boolean =>
    standbyBindStateRef.current?.isBound() === true ||
    deps.standbyPool?.snapshot().state === 'ready' ||
    standbyBindStateRef.current?.isBindingFromReadyPool() === true;
  const standbyPrimaryReadiness: StandbyPrimaryReadinessProvider | undefined =
    opts.standbyOnly === true
      ? {
          isReady: isStandbyPrimaryReady,
          waitForReady: async (timeoutMs: number) => {
            if (isStandbyPrimaryReady()) return true;
            const ac = new AbortController();
            let bindTimer: NodeJS.Timeout | undefined;
            const waiters: Array<Promise<boolean>> = [];
            if (deps.standbyPool) {
              waiters.push(deps.standbyPool.waitForReady(timeoutMs, ac.signal));
            }
            if (standbyBindStateRef.current?.isBinding() === true) {
              waiters.push(
                new Promise<boolean>((resolve) => {
                  const onAbort = () => {
                    clearTimeout(bindTimer);
                    resolve(false);
                  };
                  ac.signal.addEventListener('abort', onAbort, { once: true });
                  bindTimer = setTimeout(() => {
                    ac.signal.removeEventListener('abort', onAbort);
                    resolve(false);
                  }, timeoutMs);
                  bindTimer.unref();
                  void standbyBindStateRef.current?.waitForInFlightBind().then(
                    (bound) => {
                      clearTimeout(bindTimer);
                      ac.signal.removeEventListener('abort', onAbort);
                      resolve(bound);
                    },
                    () => {
                      clearTimeout(bindTimer);
                      ac.signal.removeEventListener('abort', onAbort);
                      resolve(false);
                    },
                  );
                }),
              );
            }
            if (waiters.length === 0) return isStandbyPrimaryReady();
            try {
              if (waiters.length === 1) {
                const ready = await waiters[0]!;
                return ready || isStandbyPrimaryReady();
              }
              const ready = await new Promise<boolean>((resolve) => {
                let remaining = waiters.length;
                let settled = false;
                for (const waiter of waiters) {
                  void waiter.then(
                    (ok) => {
                      if (settled) return;
                      if (ok || isStandbyPrimaryReady()) {
                        settled = true;
                        resolve(true);
                        return;
                      }
                      remaining -= 1;
                      if (remaining === 0) {
                        settled = true;
                        resolve(isStandbyPrimaryReady());
                      }
                    },
                    () => {
                      if (settled) return;
                      remaining -= 1;
                      if (remaining === 0) {
                        settled = true;
                        resolve(isStandbyPrimaryReady());
                      }
                    },
                  );
                }
              });
              return ready || isStandbyPrimaryReady();
            } finally {
              ac.abort();
              clearTimeout(bindTimer);
            }
          },
        }
      : undefined;

  registerWorkspaceRuntimeRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    ...(standbyPrimaryReadiness ? { standbyPrimaryReadiness } : {}),
  });
  registerWorkspaceQualifiedRuntimeRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    ...(standbyPrimaryReadiness ? { standbyPrimaryReadiness } : {}),
  });
  if (generatedUiRoutesMounted) {
    mountGeneratedUiRoutes(app, {
      workspaceRegistry,
      trustedLoopbackMode,
      daemonEnv: daemonEnvAtBoot,
      modelEnv:
        deps.generatedUiModelEnv ??
        deps.modelSelectionBaseEnv ??
        daemonEnvAtBoot,
      runtimeToken: opts.token,
      strictGate: mutate({ strict: true }),
      subscribePolicyChange: generatedUiPolicy.subscribe,
      sseAdmissionCaps,
      serveAppLifecycle,
    });
  }
  registerWorkspaceGitRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    gitState: workspaceGitState,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedGitRoutes(app, {
    workspaceRegistry,
    gitState: workspaceGitState,
    sendBridgeError,
    daemonEnv: daemonEnvAtBoot,
  });
  registerWorkspaceLocalOpenRoutes(app, {
    localFileOpenAvailable,
    trustedLoopbackMode,
    workspaceRegistry,
    mutate,
  });
  registerWorkspaceGitDiffRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  registerWorkspaceQualifiedGitDiffRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });
  registerWorkspaceGitLogRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
  });
  registerWorkspaceQualifiedGitLogRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
  });
  registerWorkspaceQualifiedGitBranchRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  mountLazyRoutes(app, {
    match: (req) =>
      /^\/workspaces\/[^/]+\/git\/remote(?:s)?(?:\/|$)/i.test(req.path),
    register: async (r) =>
      (
        await import('./routes/workspace-git-remotes.js')
      ).registerWorkspaceQualifiedGitRemotesRoutes(r, {
        workspaceRegistry,
        sendBridgeError,
        mutate,
      }),
  });
  mountLazyRoutes(app, {
    match: (req) =>
      /^\/workspaces\/[^/]+\/github\/(?:prs(?:\/|$)|default-branch\/?$|pr-template\/?$)/i.test(
        req.path,
      ),
    register: async (r) => {
      const { registerWorkspaceGitHubPrRoutesBundle } = await import(
        './routes/workspace-github-pr-bundle.js'
      );
      const prWatchUiDirOptions = deps.managedLocalWeb
        ? (
            await import('./server/pr-watch-deps.js')
          ).resolveManagedLocalPrWatchUiDirOptions(deps.managedLocalWeb)
        : undefined;
      registerWorkspaceGitHubPrRoutesBundle(r, {
        workspaceRegistry,
        sendBridgeError,
        mutate,
        ...(prWatchUiDirOptions ? { prWatchUiDirOptions } : {}),
      });
    },
  });
  // The /autofix-pr watches of a registered workspace's clone (the Web
  // Shell's "PR watches" page and scheduled-task cards). Read-only.
  registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
    workspaceRegistry,
    readWatchEvidence: deps.readWatchEvidence,
  });
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
  });
  registerSessionPrBackfillRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
    archiveCoordinator,
  });
  // Read-only reverse lookup (PR bindings → sessions) for channel workers.
  registerSessionPrBindingsRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    daemonLog,
  });
  // Read-only authorship lookup (which comments a session posted) for the
  // bound PR comment watch, so a bound session receives every other author's
  // comments but not its own.
  registerSessionPostedCommentsRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
  });

  // Workspace memory + agents CRUD routes.
  serveAppLifecycle.addAppDrain(
    mountLazyMemoryImportRoutes(app, { workspaceRegistry, mutate }).stop,
  );
  mountWorkspaceMemoryRoutes(app, {
    bridge: primaryBridge,
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountWorkspaceQualifiedMemoryRoutes(app, {
    workspaceRegistry,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });
  mountWorkspaceMemoryRememberRoutes(app, {
    bridge: primaryBridge,
    lane: workspaceRememberLane,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountWorkspaceQualifiedMemoryRememberRoutes(app, {
    mutate,
    resolveRouteDeps: (req, res, { creating, kind }) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res))
        return null;
      // The primary lane is owned locally (the same instance the ACP handle
      // uses), so the qualified route stays available for the primary even when
      // ACP HTTP is disabled. Secondary lanes live inside the ACP handle; reads
      // use a non-creating lookup so a status poll never allocates a mount.
      const handle = acpHandleRef.current;
      const lane = runtime.primary
        ? workspaceRememberLane
        : creating
          ? handle?.ensureWorkspaceRememberLane(runtime.workspaceId)
          : handle?.getWorkspaceRememberLane(runtime.workspaceId);
      if (!lane) {
        if (!handle) {
          // ACP HTTP disabled: no secondary lane can ever exist, so report a
          // permanent failure instead of a retryable 503 + Retry-After.
          res.status(501).json({
            error: 'Workspace-qualified memory is not enabled on this daemon.',
            code: 'workspace_memory_unavailable',
            workspaceCwd: runtime.workspaceCwd,
            workspaceId: runtime.workspaceId,
          });
        } else if (!creating) {
          // No mount means no tasks: answer like the per-kind GET handler.
          res.status(404).json({
            error: `Workspace memory ${kind} task not found`,
            code: `${kind}_task_not_found`,
          });
        } else {
          // Handle present but the lane is unavailable (disposed/draining):
          // a retry may succeed.
          sendWorkspaceRuntimeUnavailable(res, runtime);
        }
        return null;
      }
      return {
        bridge: runtime.bridge,
        lane,
        parseClientId: parseClientIdHeader,
        safeBody,
        isWorkspaceTrusted: () => runtime.trusted,
        captureGenerationAssertion: () => {
          const guard = runtime.generationGuard;
          return guard ? () => guard.assertOpen() : undefined;
        },
      };
    },
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/workspace\/agents(?:\/|$)/i.test(req.path),
    register: async (r) =>
      (await import('./workspace-agents.js')).mountWorkspaceAgentsRoutes(r, {
        bridge: primaryBridge,
        boundWorkspace: primaryBoundWorkspace,
        mutate,
        parseClientId: parseClientIdHeader,
        safeBody,
        isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
        captureGenerationAssertion: capturePrimaryGenerationAssertion,
      }),
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/workspace\/generate\/?$/i.test(req.path),
    register: async (r) =>
      (
        await import('./workspace-generation.js')
      ).mountWorkspaceGenerationRoutes(r, {
        workspaceRegistry,
        mutate,
        parseClientId: parseClientIdHeader,
        safeBody,
        sseAdmissionCaps,
        daemonLog,
      }),
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/workspaces\/[^/]+\/agents(?:\/|$)/i.test(req.path),
    register: async (r) =>
      (
        await import('./workspace-agents.js')
      ).mountWorkspaceQualifiedAgentsRoutes(r, {
        workspaceRegistry,
        mutate,
        parseClientId: parseClientIdHeader,
        safeBody,
      }),
  });

  const hooksWriteAvailable = Boolean(
    deps.persistSetting &&
      deps.persistSettings &&
      !opts.experimentalPairedEngines,
  );
  registerWorkspaceDiagnosticStatusRoutes(app, {
    workspaceRegistry,
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    sendBridgeError,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    hooksWriteAvailable,
  });
  registerWorkspaceQualifiedDiagnosticStatusRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    hooksWriteAvailable,
  });

  serveAppLifecycle.addAppDrain(
    mountLazyWorkspaceExtensionRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      bridge: primaryBridge,
      workspace: primaryWorkspace,
      env: primaryRuntimeEffectiveEnv,
      mutate,
      safeBody,
      sendBridgeError,
      workspaceRegistry,
      conversationRuntimeActivity,
      ...primaryRuntimeTrustOptions,
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      ...(deps.maxExtensionOperationHistory === undefined
        ? {}
        : { maxExtensionOperationHistory: deps.maxExtensionOperationHistory }),
    }),
  );

  // Workspace file routes (read-only + mutation).
  registerWorkspaceFileReadRoutes(app, {
    parseClientId: parseClientIdHeader,
  });
  registerWorkspaceQualifiedFileReadRoutes(app, {
    parseClientId: parseClientIdHeader,
    workspaceRegistry,
  });
  registerWorkspaceFileWriteRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
  });
  registerWorkspaceQualifiedFileWriteRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    workspaceRegistry,
  });
  // One shared four-slot gate bounds upload-body buffering across both the
  // legacy and workspace-qualified upload routes.
  const uploadGate = createUploadConcurrencyGate();
  registerWorkspaceFileUploadRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    uploadGate,
    ...primaryRuntimeTrustOptions,
  });
  registerWorkspaceQualifiedFileUploadRoutes(app, {
    bridge: primaryBridge,
    mutate,
    parseClientId: parseClientIdHeader,
    safeBody,
    uploadGate,
    workspaceRegistry,
  });
  mountLazyRoutes(app, {
    match: (req) => /^\/workspace\/setup-github\/?$/i.test(req.path),
    register: async (r) =>
      (
        await import('./routes/workspace-setup-github.js')
      ).registerWorkspaceSetupGithubRoutes(r, {
        boundWorkspace: primaryBoundWorkspace,
        bridge: primaryBridge,
        env: primaryRuntimeEffectiveEnv,
        ...primaryRuntimeTrustOptions,
        captureGenerationAssertion: capturePrimaryGenerationAssertion,
        mutate,
        parseClientId: parseClientIdHeader,
        safeBody,
      }),
  });
  registerWorkspaceTrustRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    workspaceRegistry,
    isStandbyBoundWorkspace: isStandbyPinnedWorkspace,
    workspaceTrustHotReloadAvailable:
      deps.workspaceTrustHotReloadAvailable === true,
    ...(deps.getWorkspaceTrustPolicySnapshot
      ? {
          getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        }
      : {}),
    mutate,
    safeBody,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedTrustRoutes(app, {
    workspaceRegistry,
    isStandbyBoundWorkspace: isStandbyPinnedWorkspace,
    workspaceTrustHotReloadAvailable:
      deps.workspaceTrustHotReloadAvailable === true,
    ...(deps.getWorkspaceTrustPolicySnapshot
      ? {
          getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        }
      : {}),
    mutate,
    safeBody,
  });

  // Dynamic workspace registration.
  const workspaceGitCloner = gitWorkspaceCloneAvailable
    ? createWorkspaceGitCloner()
    : undefined;
  const historyScope =
    !sandboxed && !hostedHarness && (authConfigured || trustedLoopbackMode)
      ? deps.persistedHistory
      : undefined;
  const workspaceManagementHandle = registerWorkspaceManagementRoutes(app, {
    historyRoot: historyScope?.runtimeBaseDir,
    maxRegisteredWorkspaces,
    workspaceRegistry,
    isStandbyBoundWorkspace: isStandbyPinnedWorkspace,
    mutate,
    safeBody,
    createWorkspaceRuntime: deps.createWorkspaceRuntime,
    managedScratchRoot: deps.managedScratchRoot,
    workspaceGitCloner,
    validateWorkspaceRuntimeForPublication:
      deps.validateWorkspaceRuntimeForPublication,
    runWorkspaceTrustOperation: deps.runWorkspaceTrustOperation,
    workspaceRegistrationStore: deps.workspaceRegistrationStore,
    getAcpHandle: () => acpHandleRef.current,
    runtimeRemoval: deps.workspaceRuntimeRemoval,
    onWorkspaceRemoved: (workspaceCwd: string) => {
      invalidateSkillsConfigStatus(workspaceCwd);
      void worktreeStandbyPools?.disposeWorkspace(workspaceCwd);
    },
    ...(deps.liveConversationWorkspace
      ? { reservedWorkspaceRoots: [deps.liveConversationWorkspace.rootPath] }
      : {}),
  });
  (
    app.locals as { workspaceManagementHandle?: WorkspaceManagementHandle }
  ).workspaceManagementHandle = workspaceManagementHandle;
  const standbyBindState =
    opts.standbyOnly === true
      ? registerStandbyControlRoutes(app, {
          workspaceRegistry,
          safeBody,
          ...(deps.liveConversationWorkspace
            ? {
                reservedWorkspaceRoots: [
                  deps.liveConversationWorkspace.rootPath,
                ],
              }
            : {}),
          isClosing: () => runtimeStopsClosing,
          isStandbyPoolReady: () =>
            deps.standbyPool?.snapshot().state === 'ready',
          onDiagnosticLine: (line) => {
            if (daemonLog) {
              daemonLog.error(line);
            } else {
              writeStderrLine(line);
            }
          },
          createWorkspaceRuntime: deps.createWorkspaceRuntime,
          disposeUnpublishedRuntime: deps.disposeUnpublishedWorkspaceRuntime,
          publishStandbyBoundRuntime:
            workspaceManagementHandle.publishStandbyBoundRuntime,
          registerPendingDirectBind: deps.registerPendingDirectBind,
        })
      : undefined;
  if (standbyBindState) {
    standbyBindStateRef.current = standbyBindState;
    serveAppLifecycle.addAppDrain(() => standbyBindState.sealAndWait());
    (
      app.locals as { standbyBindHandle?: StandbyBindStateReader }
    ).standbyBindHandle = standbyBindState;
    deps.onStandbyBindStateReady?.(standbyBindState);
  }
  (
    app.locals as {
      workspaceRuntimeRemoval?: WorkspaceRuntimeRemovalController;
    }
  ).workspaceRuntimeRemoval = deps.workspaceRuntimeRemoval;

  const broadcastSettingsChanged = createSettingsBroadcaster({
    primaryBridge,
    primaryBoundWorkspace,
    workspaceRegistry,
    invalidateServeFeaturesCache,
  });

  if (deps.persistSetting) {
    const persist = deps.persistSetting;
    const persistSetting = async (...args: Parameters<typeof persist>) => {
      await persist(...args);
    };
    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      env: primaryRuntimeEffectiveEnv,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      workspaceRegistry,
      policyEnvAvailable: () => {
        const runtime = workspaceRegistry.primary;
        return (
          !runtime.routeFileSystemFactory?.sshWorkspace &&
          runtime.provenance !== 'live-conversation' &&
          runtime.env?.effectiveEnv !== undefined
        );
      },
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      mutate,
      safeBody,
      persistSetting,
      persistSettings: deps.persistSettings,
      syncAuxModel: (scope, key, routeLabel) =>
        syncModelProvidersRuntime(`${routeLabel} ${key}`, scope),
      updateSessionWorkflow: (enabled) =>
        primaryBridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
          { enabled },
        ),
      // SSH workspaces never run Generated UI.
      generatedUiRuntimes: (userScope) =>
        (userScope
          ? workspaceRegistry.listAll()
          : [workspaceRegistry.primary]
        ).filter((runtime) => !runtime.routeFileSystemFactory.sshWorkspace),
      updateSiblingSessionWorkflows: async () => {
        for (const runtime of workspaceRegistry.listAll()) {
          if (runtime.primary) continue;
          try {
            // Each sibling re-derives its OWN post-write effective value: a
            // workspace-scope file can shadow the user write differently per
            // workspace, so the primary's value is not generally correct for
            // them.
            await withSessionWorkflowWriteLock(runtime.workspaceCwd, () =>
              runtime.bridge.invokeWorkspaceCommand(
                SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                {
                  enabled: readEffectiveSessionWorkflow(
                    runtime.workspaceCwd,
                    runtime.trusted,
                  ),
                },
              ),
            );
          } catch (err) {
            // A draining or dead sibling must not fail the write; its
            // sessions converge on daemon restart (no production caller
            // re-triggers workspaceReload on sibling runtimes).
            writeStderrLine(
              `qwen serve: Session Workflow push to sibling workspace ${runtime.workspaceCwd} failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      },
      broadcastSettingsChanged,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
      // Listed wherever Live Voice exists. The bundled Web Shell trims its
      // setup card to what applies (`/live/setup` reports `nativeHost`), so
      // off macOS it never offers to install the native Host.
      includeLiveVoice: liveVoiceSurfaceAvailable,
    });
    registerWorkspaceQualifiedSettingsRoutes(app, {
      workspaceRegistry,
      mutate,
      safeBody,
      persistSetting,
      persistSettings: deps.persistSettings,
      invalidateServeFeaturesCache,
    });
    if (deps.persistSettings && !opts.experimentalPairedEngines) {
      registerWorkspaceHooksRoutes(app, {
        boundWorkspace: primaryBoundWorkspace,
        isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
        primaryBridge,
        workspaceRegistry,
        mutate,
        safeBody,
        persistSettings: deps.persistSettings,
        captureGenerationAssertion: capturePrimaryGenerationAssertion,
      });
    }
    // Experimental paired engines put managed sessions on a second ACP child
    // this workspace-scoped mutation cannot reach; omit the route (and the
    // capability below) rather than apply it to one engine only.
    if (!opts.experimentalPairedEngines) {
      registerWorkspaceDirectoriesRoutes(app, {
        workspaceRegistry,
        mutate,
        sendBridgeError,
      });
    }
    // Process-global user-level language sync (issue #10234). Registered
    // under the same `persistSetting` availability gate as the workspace
    // settings routes and advertised as the conditional
    // `user_language_sync` capability.
    registerUserLanguageRoutes(app, {
      boundWorkspace: primaryBoundWorkspace,
      mutate,
      safeBody,
      languageCodes,
      persistSetting,
      workspaceRegistry,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, [
          primaryBridge,
          ...workspaceRegistry.list().map((runtime) => runtime.bridge),
        ]),
    });
    registerWorkspaceMcpConfigRoutes(app, {
      workspaceRegistry,
      mutate,
      safeBody,
      persistSetting,
      sendBridgeError,
      invalidateServeFeaturesCache,
      broadcastSettingsChanged,
    });
  }
  registerWorkspacePermissionsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
    safeBody,
    workspace: primaryWorkspace,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedPermissionsRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
  });
  registerWorkspaceInputHistoryRoutes(app, {
    mutate,
    safeBody,
    boundWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  mountLazyVoiceRoutes(
    app,
    {
      boundWorkspace: primaryBoundWorkspace,
      mutate,
      safeBody,
      persistSetting: deps.persistSetting,
      persistSettings: deps.persistSettings,
      transcribe: deps.voiceTranscriber,
      env: primaryRuntimeEffectiveEnv,
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      acquireVoiceLease: acquirePrimaryVoiceLease,
      ...primaryRuntimeTrustOptions,
      broadcastSettingsChanged,
      getCacheVersion: getVoiceCacheVersion,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
    },
    {
      workspaceRegistry,
      mutate,
      safeBody,
      persistSetting: deps.persistSetting,
      persistSettings: deps.persistSettings,
      transcribe: deps.voiceTranscriber,
      acquireVoiceLease: (runtime) => voiceCoordinator.acquire(runtime),
      parseAndValidateClientId: (req, res, runtime) =>
        parseAndValidateWorkspaceClientId(req, res, runtime.bridge),
      invalidateServeFeaturesCache,
      getCacheVersion: getVoiceCacheVersion,
    },
  );
  if (deps.persistSettings) {
    registerWorkspaceModelsRoutes(app, {
      workspaceRegistry,
      boundWorkspace: primaryBoundWorkspace,
      env: primaryRuntimeEffectiveEnv,
      baseEnv: deps.modelSelectionBaseEnv ?? daemonEnvAtBoot,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
      captureGenerationAssertion: capturePrimaryGenerationAssertion,
      mutate,
      safeBody,
      persistSettings: deps.persistSettings,
      allowPrivateAuthBaseUrl: opts.allowPrivateAuthBaseUrl === true,
      broadcastSettingsChanged,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
      syncModelProvidersRuntime: (writeScope, method, route) =>
        syncModelProvidersRuntime(
          route ?? `${method} /workspace/models`,
          writeScope,
        ),
    });
  }

  if (
    deps.persistSettings &&
    opts.profile !== 'hosted-harness' &&
    !opts.experimentalPairedEngines
  ) {
    registerWorkspaceModelPreferencesRoutes(app, {
      workspaceRegistry,
      mutate,
      getEnv: (runtime) =>
        getRuntimeEffectiveEnv(runtime.env) ?? daemonEnvAtBoot,
      persistSettings: deps.persistSettings,
    });
  }

  // A2UI action inbound (the upstream half of A2UI-over-MCP): user
  // interactions from web clients are proxied to the UI MCP server's
  // standard `action` tool.
  mountLazyRoutes(app, {
    match: (req) => /^\/session\/[^/]+\/a2ui-action\/?$/i.test(req.path),
    register: async (r) =>
      (await import('./routes/a2ui-action.js')).registerA2uiActionRoutes(r, {
        boundWorkspace: primaryBoundWorkspace,
        mutate,
        safeBody,
        env: primaryRuntimeEffectiveEnv,
        isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
        captureGenerationAssertion: capturePrimaryGenerationAssertion,
        getMcpServers: async () => {
          const ctx = buildWorkspaceCtx('POST /session/:id/a2ui-action');
          const status = await primaryWorkspace.getWorkspaceMcpStatus(ctx);
          return (status.servers ?? []) as Array<{
            name: string;
            mcpStatus?: string;
            config?: Record<string, unknown>;
          }>;
        },
      }),
  });

  registerWorkspaceSubscriptionRoutes(app, {
    workspaceRegistry,
    qwenCodeVersion: deps.qwenCodeVersion,
    mutate,
    persistSettings: deps.persistSettings,
    syncModelProvidersRuntime,
    sendBridgeError,
  });
  const subscriptionAuthHandle = mountLazyRoutes(app, {
    match: (req) => /^\/auth\/subscription(?:\/|$)/i.test(req.path),
    register: async (router) => {
      const { registerSubscriptionAuthRoutes } = await import(
        './routes/subscription-auth.js'
      );
      return registerSubscriptionAuthRoutes(router, mutate, async () => {
        let failed = false;
        for (const runtime of workspaceRegistry.listAll()) {
          if (runtime.generationGuard?.closed) continue;
          try {
            runtime.generationGuard?.assertOpen();
            const result = await runtime.workspaceService.reloadModelProviders(
              createBuildWorkspaceCtx(runtime.workspaceCwd)(
                'POST /auth/subscription/revoke',
              ),
              { subscriptionSignedOut: true },
            );
            if (result.status !== 'applied') failed = true;
          } catch {
            failed = true;
          }
        }
        if (failed)
          throw new Error(
            'Unable to restore model connections after sign-out.',
          );
      });
    },
  });
  const stopSubscriptionAuth = subscriptionAuthHandle.stopSync;
  app.locals['stopSubscriptionAuth'] = stopSubscriptionAuth;

  const weixinAuthHandle = mountLazyRoutes(app, {
    match: (req) => /^\/auth\/weixin(?:\/|$)/i.test(req.path),
    register: async (r) =>
      (await import('./routes/weixin-auth.js')).registerWeixinAuthRoutes(
        r,
        mutate,
      ),
  });
  const stopWeixinAuth = weixinAuthHandle.stopSync;
  app.locals['stopWeixinAuth'] = stopWeixinAuth;

  registerWorkspaceAuthRoutes(app, {
    mutate,
    deviceFlowRegistry,
    getSupportedDeviceFlowProviders,
    sendBridgeError,
    boundWorkspace: primaryBoundWorkspace,
    allowPrivateAuthBaseUrl: opts.allowPrivateAuthBaseUrl === true,
    installAuthProvider: deps.installAuthProvider,
    syncModelProvidersRuntime: () =>
      syncModelProvidersRuntime('POST /workspace/auth/provider'),
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });

  const virtualSubagentSessions = new VirtualSubagentSessions();
  const liveConversationWorkspaceForRoutes = deps.liveConversationWorkspace;

  registerSessionCatalogRoutes(app, workspaceRegistry);
  registerSessionSupervisorRoutes(app, {
    ...createSupervisorScope({
      onInvalid: (event) =>
        daemonLog?.warn('session supervisor rejected model item', {
          workspaceId: event.workspaceId,
          sessionId: event.sessionId,
          reason: event.reason,
        }),
    }),
    workspaceRegistry,
    archiveCoordinator,
    runtimeToken: opts.token,
    strictGate: mutate({ strict: true }),
    daemonLog,
    promptDeadlineMs: opts.promptDeadlineMs,
    isLiveSessionActive: (id) => liveCoordinator.isActiveSession(id),
  });
  registerAutofixPrSessionStartRoutes(app, {
    gate: deps.autofixFleet,
    strictSupported: () =>
      deps.getAutofixFleetAuditHooks?.()?.getAuditSnapshot?.()
        ?.strictSupported === true,
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
    promptDeadlineMs: opts.promptDeadlineMs,
    ...(deps.repairModelRouter
      ? { repairModelRouter: deps.repairModelRouter }
      : {}),
  });
  const promptLinkStore = new PromptLinkStore({
    onWarn: (msg, detail) => daemonLog?.warn(msg, detail),
  });
  if (!sandboxed && !hostedHarness) {
    registerPortableSessionRoutes(
      app,
      {
        workspaceRegistry,
        archiveCoordinator,
        requestedSessionIdAdmission,
        policy: deps.sessionPortabilityPolicy,
      },
      mutate({ strict: true }),
    );
  }
  const { resolveSubagentSessionRuntime } = registerSessionRoutes(app, {
    resolveHistory:
      historyScope && deps.workspaceRegistrationStore
        ? createHistoryResolver(
            historyScope,
            deps.workspaceRegistrationStore,
            workspaceRegistry,
            workspaceManagementHandle.historyUnavailable,
          )
        : undefined,
    sessionArtifactsPersistenceAvailable:
      deps.sessionArtifactsPersistenceAvailable !== false,
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspaceRegistry,
    archiveCoordinator,
    requestedSessionIdAdmission,
    exportChannel,
    // Late-bound: the refresh timer is started before this app exists, so the
    // serve root installs the hook on locals and it is read per restore.
    onSessionRestored: ({ workspaceCwd, sessionId }) => {
      (
        app.locals as {
          prWatchDrainNow?: (cwd: string, sessionId?: string) => void;
        }
      ).prWatchDrainNow?.(workspaceCwd, sessionId);
    },
    mutate,
    sendBridgeError,
    getLoadAdmissionSnapshot: healthMonitors.getLoadAdmissionSnapshot,
    getHostMemorySnapshot: healthMonitors.getHostMemorySnapshot,
    worktreeStandbyPools,
    ...(deps.globalLayersSnapshot !== undefined
      ? { globalLayersSnapshot: deps.globalLayersSnapshot }
      : {}),
    daemonEnv: daemonEnvAtBoot,
    daemonLog,
    sseAdmissionCaps,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
    promptLinkStore,
    promptDeadlineMs: opts.promptDeadlineMs,
    sessionShellCommandEnabled,
    executionSandbox: deps.executionSandbox,
    languageCodes,
    virtualSubagentSessions,
    conversationRuntimeActivity,
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    isLiveSessionActive: (sessionId: string) =>
      liveCoordinator.isActiveSession(sessionId),
    ...(liveConversationWorkspaceForRoutes
      ? {
          ensureConversationRuntime: ensureConversationRuntimeWithLifecycle,
          liveConversationRootPath: liveConversationWorkspaceForRoutes.rootPath,
          materializeLiveConversationDirectory: (sessionId: string) =>
            liveConversationWorkspaceForRoutes.materializeConversationDirectory(
              sessionId,
            ),
        }
      : {}),
  });
  // The PR watch's in-process wake shares this instance with the routes: a
  // second tracker would not see these reservations and could restore over one.
  (
    app.locals as {
      requestedSessionIdAdmission?: RequestedSessionIdAdmission;
    }
  ).requestedSessionIdAdmission = requestedSessionIdAdmission;
  // Same reason: a live-conversation restore throws without this, so the wake
  // would report every session in such a workspace unavailable.
  if (liveConversationWorkspaceForRoutes) {
    (
      app.locals as {
        materializeLiveConversationDirectory?: (
          sessionId: string,
        ) => Promise<string>;
      }
    ).materializeLiveConversationDirectory = (sessionId: string) =>
      liveConversationWorkspaceForRoutes.materializeConversationDirectory(
        sessionId,
      );
  }
  if (standaloneSessionService) {
    registerStandaloneSessionRoutes(app, {
      service: standaloneSessionService,
      mutate,
      sendBridgeError,
      isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    });
    standaloneSessionsAvailable = true;
  }

  registerWorkspaceMcpControlRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    workspace: primaryWorkspace,
    mutate,
    safeBody,
    sendBridgeError,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
  });
  registerWorkspaceQualifiedMcpControlRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  registerWorkspaceRuntimeMcpRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
  });
  const channelWorkerControl =
    deps.getChannelWorkerControl ??
    (deps.getChannelWorkerSnapshot
      ? () => {
          const workers = deps.getChannelWorkerSnapshots?.() ?? [];
          const primary = deps.getChannelWorkerSnapshot!();
          return {
            enabled:
              workers.length > 0
                ? workers.some((worker) => worker.enabled)
                : primary.enabled,
            selection: null,
            transition: 'idle' as const,
            workers,
          };
        }
      : undefined);
  if (
    channelWorkerControl &&
    (deps.reloadChannelWorker ||
      (deps.setChannelWorkerSelection && deps.stopChannelWorker))
  ) {
    registerWorkspaceChannelControlRoutes(app, {
      getChannelWorkerControl: channelWorkerControl,
      ...(deps.isChannelControlDraining
        ? { isDaemonDraining: deps.isChannelControlDraining }
        : {}),
      ...(deps.isChannelControlInitializing
        ? { isManagerInitializing: deps.isChannelControlInitializing }
        : {}),
      ...(deps.setChannelWorkerSelection
        ? { setChannelWorkerSelection: deps.setChannelWorkerSelection }
        : {}),
      ...(deps.stopChannelWorker
        ? { stopChannelWorker: deps.stopChannelWorker }
        : {}),
      ...(deps.reloadChannelWorker
        ? { reloadChannelWorker: deps.reloadChannelWorker }
        : {}),
      mutate,
      safeBody,
      sendBridgeError,
      parseAndValidateClientId: (req, res) =>
        parseAndValidateWorkspaceClientId(req, res, primaryBridge),
    });
  }
  if (deps.channelManagementService) {
    const resolveService = deps.channelManagementService;
    mountLazyRoutes(app, {
      match: (req) =>
        /^\/(?:workspace|workspaces\/[^/]+)\/(?:channel-types\/?$|channel-qr-logins(?:\/|$)|channels(?:\/|$))/i.test(
          req.path,
        ),
      register: async (r) =>
        (
          await import('./routes/workspace-channel-management.js')
        ).registerWorkspaceChannelManagementRoutes(r, {
          primaryRuntime,
          workspaceRegistry,
          resolveService,
          mutate,
          safeBody,
          parseAndValidateClientId: (req, res, runtime) =>
            parseAndValidateWorkspaceClientId(req, res, runtime.bridge),
          daemonEnv: daemonEnvAtBoot,
          conversationRuntimeActivity,
        }),
    });
  }
  registerWorkspaceChannelObservedContactRoutes(app, {
    primaryWorkspace: primaryBoundWorkspace,
    workspaceRegistry,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    conversationRuntimeActivity,
  });
  const beforePrimaryChildReload =
    opts.standbyOnly === true
      ? async (runtime: WorkspaceRuntime) => {
          if (
            !runtime.primary ||
            (runtime.bridge.isWorkspaceControlLive?.() ??
              runtime.bridge.isChannelLive?.()) === true
          ) {
            return;
          }
          await standbyBindStateRef.current?.bindPrimaryWorkspaceLazily(
            runtime,
          );
        }
      : undefined;
  registerWorkspaceLifecycleRoutes(app, {
    workspaceRegistry,
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
    ...(beforePrimaryChildReload ? { beforePrimaryChildReload } : {}),
  });
  registerWorkspaceQualifiedLifecycleRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
    ...(beforePrimaryChildReload ? { beforePrimaryChildReload } : {}),
  });
  registerWorkspaceToolsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    workspace: primaryWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
    mutate,
    safeBody,
    sendBridgeError,
    parseAndValidateClientId: (req, res) =>
      parseAndValidateWorkspaceClientId(req, res, primaryBridge),
    invalidateServeFeaturesCache,
  });
  registerWorkspaceQualifiedToolsRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
  });
  mountLazyRoutes(app, {
    match: (req) =>
      /^\/(?:skills\/activation\/?$|workspace\/(?:config\/skills|runtime\/skills|skills)(?:\/|$)|workspaces\/[^/]+\/(?:config\/skills|runtime\/skills|skills)(?:\/|$))/i.test(
        req.path,
      ),
    register: async (router) => {
      const [
        {
          registerWorkspaceSkillsRoutes,
          registerWorkspaceQualifiedSkillsRoutes,
        },
        { SkillInstallAttemptStore },
        { installWorkspaceSkill, deleteWorkspaceSkill },
      ] = await Promise.all([
        import('./routes/workspace-skills.js'),
        import('./skill-install-attempts.js'),
        import('./workspace-skill-management.js'),
      ]);
      const archiveInstalls = new SkillInstallAttemptStore();
      registerWorkspaceSkillsRoutes(router, {
        archiveInstalls,
        getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        workspaceRuntime: primaryRuntime,
        workspaceRegistry,
        isStandbyBoundWorkspace,
        mutate,
        safeBody,
        sendBridgeError,
        getSkillsConfigStatus,
        invalidateSkillsConfigStatus,
        ...(deps.persistUserSkillsActivation
          ? {
              persistUserSkillsActivation: (skillNames, activation) =>
                deps.persistUserSkillsActivation!(
                  primaryBoundWorkspace,
                  skillNames,
                  activation,
                  capturePrimaryGenerationAssertion(),
                ),
            }
          : {}),
        installSkillConfig: (workspaceCwd, request, options) =>
          installWorkspaceSkill(
            workspaceCwd,
            request,
            primaryEffectiveEnv?.['GH_TOKEN'] ??
              primaryEffectiveEnv?.['GITHUB_TOKEN'] ??
              daemonEnvAtBoot['GH_TOKEN'] ??
              daemonEnvAtBoot['GITHUB_TOKEN'],
            capturePrimaryGenerationAssertion(),
            options,
          ),
        deleteSkillConfig: (workspaceCwd, scope, skillName, installedPath) =>
          deleteWorkspaceSkill(
            workspaceCwd,
            scope,
            skillName,
            installedPath,
            capturePrimaryGenerationAssertion(),
          ),
        parseAndValidateClientId: (req, res) =>
          parseAndValidateWorkspaceClientId(req, res, primaryBridge),
      });
      registerWorkspaceQualifiedSkillsRoutes(router, {
        archiveInstalls,
        getWorkspaceTrustPolicySnapshot: deps.getWorkspaceTrustPolicySnapshot,
        isStandbyBoundWorkspace,
        getSkillsSnapshot: (workspaceCwd) =>
          trustedSkillsConfigStatus.snapshot(workspaceCwd),
        workspaceRegistry,
        mutate,
        safeBody,
        sendBridgeError,
        getSkillsConfigStatus,
        invalidateSkillsConfigStatus,
      });
    },
  });

  // Durable scheduled-tasks CRUD (the Web Shell "Scheduled tasks" page).
  // Reads/writes the per-project cron file only; firing stays with the
  // session-side scheduler. Non-strict mutate: creating a scheduled prompt
  // is the same capability class as POST /session/:id/prompt.
  //
  // The bridge is passed ONLY when resident task-session management is enabled.
  // Binding a task to a dedicated session is only safe when something keeps that
  // session resident and reloads it after a restart (the keepalive + rehydration
  // below); without it, a bound task would fire only inside a session nothing
  // revives and silently go dormant. So embedders that leave the manager off
  // get UNBOUND tasks (shared-owner firing) instead.
  registerScheduledTasksRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    mutate,
    safeBody,
    bridge: deps.manageScheduledTaskSessions ? primaryBridge : undefined,
    getRuntime: () =>
      workspaceRegistry.primaryEntry.state === 'active'
        ? workspaceRegistry.primaryEntry.current?.runtime
        : undefined,
    cleanupSession,
    workspaceRegistry,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
  });

  // Workspace-wide active-goal listing (the Web Shell "Goals" page). Read-only
  // GET like /daemon/status: it fans out to the live sessions and reports what
  // their in-memory goal stores hold.
  registerGoalsRoutes(app, {
    boundWorkspace: primaryBoundWorkspace,
    bridge: primaryBridge,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  // The qualified listing lets a multi-workspace Web Shell aggregate every
  // registered project's goals, not just the primary's.
  registerWorkspaceQualifiedGoalsRoutes(app, {
    workspaceRegistry,
    conversationRuntimeActivity,
  });
  registerPromptLinksRoutes(app, { store: promptLinkStore, mutate, safeBody });

  // The primary workspace's /autofix-pr watches, read from the clone's files
  // (as `qwen autofix-pr status` lists them). Read-only.
  registerAutofixPrWatchesRoutes(app, {
    readWatchEvidence: deps.readWatchEvidence,
    boundWorkspace: primaryBoundWorkspace,
    isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
    captureGenerationAssertion: capturePrimaryGenerationAssertion,
  });
  if (deps.autofixFleet) {
    registerAutofixPrFleetRoutes(app, {
      fleet: deps.autofixFleet,
      ...(deps.getAutofixFleetAuditHooks
        ? { getAuditHooks: deps.getAutofixFleetAuditHooks }
        : {}),
    });
  }
  registerPrWatchDiagnosticsRoutes(app, {
    ...(deps.getPrWatchDiagnostics
      ? { getSnapshot: deps.getPrWatchDiagnostics }
      : {}),
  });

  // Being joined as a runtime (`hosts/service`, `hosts/connect`) needs only
  // the bearer gate, a trusted workspace and the mutation gate — not the
  // collaboration opt-in, so a running daemon can join without a restart.
  registerAgentHostRuntimeRoutes(
    app,
    '/workspaces/:workspace/agent',
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) {
        return undefined;
      }
      return runtime;
    },
    () => mutate(),
  );

  // Reconnect, in the background, every saved Host connection (`qwen agents
  // join`, `hosts/connect`) of every trusted workspace, including ones
  // registered or trusted after boot. The real daemon only, like
  // scheduled-task residency below: tests and embeds that call
  // createServeApp must not dial out on the strength of ~/.qwen.
  if (manageScheduledTaskSessions) {
    const agentHostRestore = new AbortController();
    (app.locals as { stopAgentHostRestore?: () => void }).stopAgentHostRestore =
      () => agentHostRestore.abort();
    void import('./agent-host-connections.js')
      .then(({ restoreAgentHostConnections }) =>
        restoreAgentHostConnections({
          signal: agentHostRestore.signal,
          runtimeFor: (workspaceCwd) => {
            const runtime = workspaceRegistry.getByWorkspaceCwd(workspaceCwd);
            if (!runtime?.generationGuard || runtime.generationGuard.closed) {
              return undefined;
            }
            const trusted = runtime.primary
              ? isPrimaryWorkspaceTrusted()
              : runtime.trusted;
            return trusted ? runtime : undefined;
          },
        }),
      )
      .catch((error: unknown) =>
        writeStderrLine(
          `qwen serve: could not restore Agent Host connections: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  // Gated on the opt-in, and gated by *not registering* rather than by
  // refusing inside the handlers. Skipping the call leaves the routes 404,
  // which is also what the absent `agent_collaboration_v1` capability tells
  // clients.
  if (anyAgentCollaborationEnabled()) {
    registerWorkspaceAgentRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
    });
    // Session multi-agent: agents answering @-mentions in a chat session.
    registerSessionAgentRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
      agentChainLimitFor,
      agentTokenBudgetFor,
      daemonLoopbackBaseUrl,
      standaloneSessionService: () => standaloneSessionService,
      sseAdmissionCaps,
      daemonLog,
    });
    // Squads: a leader agent that coordinates member agents in a session.
    registerSessionAgentSquadRoutes(app, {
      workspaceRegistry,
      mutate,
      isAgentCollaborationEnabledFor,
    });
    agentCollaborationRoutesMounted = true;
  }

  // The same CRUD surface, workspace-qualified, so a multi-workspace Web Shell
  // manages every registered project's schedule against that project's own cron
  // file (and its own session bridge) rather than always the primary's. Each
  // request resolves + trust-checks `:workspace` before any read/write.
  registerWorkspaceQualifiedScheduledTasksRoutes(app, {
    workspaceRegistry,
    mutate,
    safeBody,
    manageScheduledTaskSessions: deps.manageScheduledTaskSessions === true,
    channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
    cleanupSession,
    conversationRuntimeActivity,
  });

  mountLazyRoutes(app, {
    match: (req) => /^\/usage\/dashboard(?:\/progress)?\/?$/i.test(req.path),
    register: async (r) =>
      (await import('./routes/usage-stats.js')).registerUsageStatsRoutes(r, {
        getLedgerRuntimeBaseDirs: () => [
          ...workspaceRegistry
            .listManaged()
            .filter((runtime) => runtime.trusted)
            .map((runtime) => runtime.sessionRuntimeBaseDir),
          Storage.getGlobalQwenDir(), // CLI-global, not workspace-owned.
        ],
      }),
  });

  // Resident management of scheduled-task-owned sessions — opt-in, so tests and
  // embeds that call createServeApp neither spawn sessions on boot nor hold a
  // heartbeat timer (both would read the bound workspace's real tasks file).
  if (manageScheduledTaskSessions) {
    const restoreScheduledSession = async (
      runtime: WorkspaceRuntime,
      request: KeepaliveSessionResumeRequest,
    ) => {
      const generation = workspaceRegistry.getManagedEntryByWorkspaceId(
        runtime.workspaceId,
      )?.current;
      if (generation?.runtime !== runtime) {
        throw new WorkspaceGenerationClosedError();
      }
      const assertOpen = () => generation.guard.assertOpen();
      assertOpen();
      const result = await restoreSessionCore({
        action: 'resume',
        runtime,
        workspaceCwd: runtime.workspaceCwd,
        sessionId: request.sessionId,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: assertOpen,
        daemonLog,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: undefined,
        approvalMode: undefined,
        restoreSource: {
          sourceType: request.sourceType,
          sourceId: request.sourceId,
        },
        isCancelled: () => runtimeStopsClosing,
      });
      if (result.kind !== 'restored') {
        throw new Error('Scheduled session restore was cancelled');
      }
      return result.session;
    };
    const registerScheduledTaskAuthorizations = (
      workspaceCwd: string,
      tasks: readonly DurableCronTask[],
    ) => {
      const authorizations = deps.channelDeliveryAuthorizations;
      if (!authorizations) return;
      for (const task of tasks) {
        registerScheduledTaskDelivery(authorizations, workspaceCwd, task);
      }
    };
    // Keepalive: keep task sessions resident so their in-child schedulers keep
    // ticking rather than being idle-reaped, AND revive a re-enabled bound
    // session the reaper already let go. The revive loop is needed even when the
    // reaper is disabled (idle timeout ≤ 0), because archiving a task closes its
    // session — so this always runs when task sessions are managed, not only
    // when a reaper is active.
    const idleTimeoutMs =
      opts.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
    const keepaliveIntervalMs = computeKeepaliveIntervalMs(idleTimeoutMs);

    // Rehydrate task-owned sessions on boot so their schedulers re-arm after a
    // restart (a bound task fires only in its own session, which nothing else
    // reloads). Fire-and-forget so it never delays the server coming up; a
    // no-op when there are no bound tasks. Deliberately not awaited.
    const rehydrateWorkspace = (runtime: WorkspaceRuntime) => {
      rehydratingWorkspaces.add(runtime);
      void runWithWorkspaceRuntimeStorage(runtime, () =>
        rehydrateScheduledTaskSessions({
          bridge: runtime.bridge,
          restoreSession: (request) =>
            restoreScheduledSession(runtime, request),
          boundWorkspace: runtime.workspaceCwd,
          getWorktreeRoot: () => resolveRuntimeWorktreeRootSetting(runtime),
          loadTimeoutMs: scheduledTaskRestoreTimeoutMs,
          onTasksRead: (tasks) => {
            registerScheduledTaskAuthorizations(runtime.workspaceCwd, tasks);
            return reconcileScheduledTaskWebhooks(runtime.workspaceCwd);
          },
          onError: (sessionId, err) => {
            process.stderr.write(
              `qwen serve: failed to rehydrate scheduled-task session ${sessionId}: ${
                err instanceof Error ? err.message : String(err)
              }\n`,
            );
          },
          // Outer catch is defense-in-depth: rehydrateScheduledTaskSessions already
          // catches readCronTasks failures and per-session load errors internally
          // (returning { loaded, failed }), so this only guards an unexpected throw
          // from the function entry itself. Log rather than swallow it — a silent
          // failure here leaves every bound task dormant with no diagnostic.
        }),
      )
        .catch((err) => {
          process.stderr.write(
            `qwen serve: unexpected scheduled-task rehydration failure: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        })
        .finally(() => {
          rehydratingWorkspaces.delete(runtime);
        });
    };

    // Every trusted workspace gets its own keepalive + rehydration against its
    // own cron file + bridge.
    const keepaliveStops = new Map<string, () => void>();
    const retentions = new Map<string, WorktreeRetentionController>();
    const stopRetentionForWorkspace = createRetentionStopTracker(
      retentions,
      retentionStops,
      retentionStopFailures,
    );
    const startKeepaliveForWorkspace = (
      runtime: WorkspaceRuntime,
      initialDelayMs = 0,
    ) => {
      if (runtimeStopsClosing) return;
      if (
        opts.standbyOnly === true &&
        runtime.primary &&
        !standbyBindStateRef.current?.isBoundWorkspaceCwd(runtime.workspaceCwd)
      ) {
        return;
      }
      const trusted = runtime.primary
        ? isPrimaryWorkspaceTrusted()
        : runtime.trusted;
      if (!trusted) return;
      if (keepaliveStops.has(runtime.workspaceCwd)) return;
      const keepalive = startScheduledTaskKeepalive({
        bridge: runtime.bridge,
        restoreSession: (request) => restoreScheduledSession(runtime, request),
        boundWorkspace: runtime.workspaceCwd,
        intervalMs: keepaliveIntervalMs,
        reviveTimeoutMs: scheduledTaskRestoreTimeoutMs,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        getWorktreeRoot: () => resolveRuntimeWorktreeRootSetting(runtime),
        cleanupSession: (sessionId) => cleanupSession(runtime, sessionId),
        onTasksRead: (tasks) => {
          registerScheduledTaskAuthorizations(runtime.workspaceCwd, tasks);
          return reconcileScheduledTaskWebhooks(runtime.workspaceCwd);
        },
      });
      retentions.set(
        runtime.workspaceCwd,
        startWorktreeRetention(runtime, workspaceRegistry, archiveCoordinator, {
          initialDelayMs,
        }),
      );
      scheduledActivity.set(
        runtime,
        () =>
          keepalive.activeWork ||
          retentions.get(runtime.workspaceCwd)?.activeWork === true,
      );
      rehydrateWorkspace(runtime);
      keepaliveStops.set(runtime.workspaceCwd, keepalive.stop);
    };
    for (const runtime of workspaceRegistry.list()) {
      startKeepaliveForWorkspace(runtime, deps.worktreeRetentionInitialDelayMs);
    }

    // Park a combined stop fn on `app.locals` (same pattern as `fsFactory` /
    // `boundWorkspace` / `acpHandle` above) so the shutdown sequence in
    // run-qwen-serve.ts can invoke it without threading it back through the
    // createServeApp return type. Stopping all is idempotent per keepalive.
    (
      app.locals as { stopScheduledTaskKeepalive?: () => void }
    ).stopScheduledTaskKeepalive = () => {
      runtimeStopsClosing = true;
      for (const workspaceCwd of retentions.keys()) {
        void stopRetentionForWorkspace(workspaceCwd);
      }
      for (const stop of keepaliveStops.values()) stop();
      keepaliveStops.clear();
    };
    (
      app.locals as {
        stopScheduledTaskKeepaliveForWorkspace?: (
          workspaceCwd: string,
        ) => Promise<void> | undefined;
      }
    ).stopScheduledTaskKeepaliveForWorkspace = (workspaceCwd) => {
      const stopped = stopRetentionForWorkspace(workspaceCwd);
      keepaliveStops.get(workspaceCwd)?.();
      keepaliveStops.delete(workspaceCwd);
      return stopped;
    };
    (
      app.locals as {
        startScheduledTaskKeepaliveForWorkspace?: (
          runtime: WorkspaceRuntime,
        ) => void;
      }
    ).startScheduledTaskKeepaliveForWorkspace = startKeepaliveForWorkspace;
  }

  registerPermissionRoutes(app, {
    bridge: primaryBridge,
    workspaceRegistry,
    daemonLog,
    mutate,
    sendPermissionVoteError,
    conversationRuntimeActivity,
  });

  registerSseEventsRoutes(app, {
    bridge: primaryBridge,
    workspaceRegistry,
    daemonLog,
    writerIdleTimeoutMs: opts.writerIdleTimeoutMs,
    admissionCaps: sseAdmissionCaps,
    sendBridgeError,
    virtualSubagentSessions,
    resolveSubagentSessionRuntime,
    conversationRuntimeActivity,
  });

  // Official ACP Streamable HTTP transport (RFD #721) mounted at `/acp`
  // alongside the REST surface, sharing this same `bridge` instance.
  // Additive + toggleable (`QWEN_SERVE_ACP_HTTP=0` opts out).
  // See `docs/design/daemon-acp-http/README.md` for the dual-transport
  // decision. Mounted AFTER the REST routes (distinct path, no overlap)
  // and BEFORE the final error handler so malformed `/acp` bodies still
  // route through the JSON error contract below.
  acpHandleRef.current = mountAcpHttp(app, primaryBridge, {
    enabled: acpHttpEnabledAtBoot,
    boundWorkspace: primaryBoundWorkspace,
    daemonEnv: daemonEnvAtBoot,
    sseAdmissionCaps,
    // Phase 4 (issue #6378): pass the registry so `/workspaces/:workspace/acp`
    // mounts a per-runtime ACP dispatcher for each registered workspace.
    workspaceRegistry,
    isPrimaryWorkspaceTrusted,
    archiveCoordinator,
    requestedSessionIdAdmission,
    workspace: primaryWorkspace,
    fsFactory: primaryRouteFileSystemFactory,
    deviceFlowRegistry,
    token: opts.token,
    // The WS upgrade bypasses Express middleware, so it needs the same
    // listener-scoped credentials the REST gate uses — otherwise the
    // `qwen-bearer.*` subprotocol would be a way around the scoping.
    credentials,
    // Mirror the REST CORS allowlist onto the WS CSRF wall so an
    // explicitly permitted origin (e.g. the extension's
    // `chrome-extension://<id>`) or an operator-approved primary origin
    // can open the reverse tool channel without restarting the daemon.
    allowedOrigins: originAllowlist,
    hostname: opts.hostname,
    sessionShellCommandEnabled,
    workspaceRememberLane,
    isLiveSessionActive: (sessionId) =>
      liveCoordinator.isActiveSession(sessionId),
    isStandbyBoundWorkspace: isStandbyPinnedWorkspace,
    ...(liveConversationWorkspaceForRoutes
      ? {
          liveSessionIsolation: {
            materializeConversationDirectory: (sessionId: string) =>
              liveConversationWorkspaceForRoutes.materializeConversationDirectory(
                sessionId,
              ),
          },
        }
      : {}),
    ...(standaloneSessionService ? { standaloneSessionService } : {}),
    checkRate: rateLimiter?.checkRate,
    executionSandbox: deps.executionSandbox,
    clientMcpOverWs: !sandboxed && opts.clientMcpOverWs === true,
    // Reverse tool channel (issue #5626, Phase 2). Per-connection provider:
    // on `mcp_register` it records the WS registrar's sender in the shared
    // registry and adds an SDK-type runtime MCP server in the ACP child
    // (originator = the connection id). Only meaningful when
    // `clientMcpOverWs` is on; the WS layer never builds a provider otherwise.
    ...(!sandboxed && opts.clientMcpOverWs === true
      ? {
          clientMcpProviderFactory: (connectionId: string) =>
            createClientMcpServerProvider(
              primaryRuntime.clientMcpSenderRegistry,
              primaryBridge,
              connectionId,
            ),
        }
      : {}),
    // Plan C CDP tunnel (issue #5626): the `/cdp` branch + `cdp_*` routing
    // activate only when the flag is on and a registry is supplied.
    cdpTunnelOverWs: !sandboxed && opts.cdpTunnelOverWs === true,
    ...(!sandboxed && cdpTunnelRegistry ? { cdpTunnelRegistry } : {}),
    ...(managedLocalJava
      ? {
          managedTerminalUpgrade: {
            matches: (rawPath: string) =>
              isManagedTerminalUpgradePath(rawPath) ||
              isManagedAcpUpgradePath(rawPath, false),
            forward: (
              req: IncomingMessage,
              socket: Duplex,
              head: Buffer,
              tracked: Set<Duplex>,
            ) => {
              const rawPath = (req.url ?? '').split('?')[0] ?? '';
              if (isManagedTerminalUpgradePath(rawPath)) {
                forwardManagedTerminalUpgrade(
                  managedLocalJava,
                  req,
                  socket,
                  head,
                  tracked,
                );
              } else if (isManagedAcpUpgradeRequest(req, false)) {
                forwardManagedAcpUpgrade(
                  managedLocalJava,
                  req,
                  socket,
                  head,
                  tracked,
                );
              } else {
                socket.destroy();
              }
            },
          },
        }
      : {}),
    // Browser captures audio and streams raw PCM here; the daemon transcribes
    // server-side via the reused CLI voice pipeline. Shares the ACP upgrade
    // listener's loopback/CSRF/bearer checks.
    extraWsRoutes: applyServeSandboxWsRoutes(sandboxed, [
      ...(liveVoiceSurfaceAvailable
        ? [
            {
              path: '/live/web',
              onConnection: (ws, req) => {
                if (!liveVoiceEnabled) {
                  ws.close(4003, 'Live Voice is disabled.');
                  return;
                }
                // Same bar as `/voice/stream`: an untrusted workspace never
                // gets a microphone channel into the daemon.
                if (!isPrimaryWorkspaceTrusted()) {
                  ws.close(4003, 'Workspace is not trusted.');
                  return;
                }
                liveCoordinator.attachBrowserHost(ws, {
                  takeover:
                    new URL(
                      req.url ?? '/',
                      'http://localhost',
                    ).searchParams.get('takeover') === '1',
                });
              },
            } satisfies ExtraWsRoute,
          ]
        : []),
      ...(liveNativeHostAvailable
        ? [
            {
              path: '/live/host',
              onConnection: (ws, req) => {
                if (!liveVoiceEnabled) {
                  ws.close(4003, 'Live Voice is disabled.');
                  return;
                }
                const header = req.headers['x-qwen-live-nonce'];
                liveCoordinator.attachHost(
                  ws,
                  typeof header === 'string' ? header : undefined,
                );
              },
            } satisfies ExtraWsRoute,
          ]
        : []),
      {
        path: '/voice/stream',
        onConnection: createLazyVoiceWsConnectionHandler(
          primaryBoundWorkspace,
          {
            env: primaryRuntimeEffectiveEnv,
            isWorkspaceTrusted: isPrimaryWorkspaceTrusted,
            acquireVoiceLease: acquirePrimaryVoiceLease,
            recordUsage: (id, u) =>
              primaryBridge.recordSessionModelUsage(id, u),
          },
        ),
      },
      createTerminalWsHandler(webTerminalRegistry, (selector) => {
        const runtime = resolveRegisteredWorkspaceRuntimeByPathSelector(
          workspaceRegistry,
          selector,
        );
        if (
          !runtime ||
          (runtime.primary ? !isPrimaryWorkspaceTrusted() : !runtime.trusted)
        ) {
          return undefined;
        }
        return {
          workspaceCwd: runtime.workspaceCwd,
          env: getRuntimeEffectiveEnv(runtime.env) ?? daemonEnvAtBoot,
          ...(runtime.routeFileSystemFactory.sshWorkspace
            ? {
                command: sshCommand(
                  runtime.routeFileSystemFactory.sshWorkspace,
                  `cd ${quoteSshArgument(runtime.routeFileSystemFactory.sshWorkspace.directory)} && exec "\${SHELL:-/bin/sh}" -l`,
                  true,
                ),
              }
            : {}),
        };
      }),
    ]),
    workspaceVoiceConnection: sandboxed
      ? undefined
      : (runtime, ws, req) =>
          createLazyVoiceWsConnectionHandler(runtime.workspaceCwd, {
            env: getRuntimeEffectiveEnv(runtime.env),
            isWorkspaceTrusted: () => runtime.trusted,
            acquireVoiceLease: () => voiceCoordinator.acquire(runtime),
            recordUsage: (id, u) =>
              runtime.bridge.recordSessionModelUsage(id, u),
          })(ws, req),
  });
  if (acpHandleRef.current) {
    app.locals['acpHandle'] = acpHandleRef.current;
  }
  runtimeStopReady = !!(
    deps.managedChildProcesses &&
    deps.workspaceRuntimeRemoval &&
    acpHandleRef.current &&
    deps.manageScheduledTaskSessions &&
    workspaceRegistry
      .listManaged()
      .some(
        (runtime) =>
          typeof runtime.bridge.stopWorkspaceRuntime === 'function' &&
          typeof runtime.bridge.getRuntimeStopCompletion === 'function' &&
          typeof runtime.bridge.getRuntimeStopSnapshot === 'function',
      )
  );
  if (deps.managedChildProcesses) {
    const idleReclamation = createIdleAcpReclamation({
      registry: workspaceRegistry,
      processes: deps.managedChildProcesses.registry,
      policy: deps.managedChildProcesses.policy,
      ownsBridge:
        deps.managedChildProcesses.ownsBridge ??
        ((candidate) => candidate === defaultBridgeForAdmission),
      getActivity: (runtime) => {
        if (
          !deps.workspaceRuntimeRemoval ||
          !acpHandleRef.current ||
          !supportsWorkspaceRuntimeLifecycle(runtime.bridge)
        )
          return undefined;
        return readWorkspaceActivity(
          runtime,
          deps.workspaceRuntimeRemoval.getActivity(runtime),
          acpHandleRef.current.getWorkspaceActivity(runtime.workspaceId),
        );
      },
    });
    reclaimIdleAcp = idleReclamation.reclaim;
    app.locals['reclaimIdleAcp'] = reclaimIdleAcp;
    app.locals['sweepIdleAcp'] = idleReclamation.sweep;
  }

  // Resolve both socket services against the live ACP mount, never stale.
  const localListenerOptions = {
    getPort,
    attachWebSocket: (server: import('node:http').Server) =>
      acpHandleRef.current?.attachServer(server),
    detachWebSocket: (server: import('node:http').Server) =>
      acpHandleRef.current?.detachServer(server),
    tlsPaths:
      opts.tlsCert && opts.tlsKey
        ? { cert: opts.tlsCert, key: opts.tlsKey }
        : undefined,
  };
  // Local Control: the LAN listener serves THIS app, so the service is built
  // here where the credential store and the CORS allowlist it has to mutate
  // both live. Published on `app.locals` alongside `acpHandle` — the same
  // channel `runQwenServe` already uses to reach into the constructed app for
  // lifecycle work (drain, dispose).
  const localControlService = new LocalControlService({
    ...localListenerOptions,
    app,
    credentials,
    originAllowlist,
    daemonLog,
  });
  app.locals['localControlService'] = localControlService;

  serveAppLifecycle.addAppDrain(
    mountLazyRemoteAccessRoutes(
      app,
      { ...localListenerOptions, credentials },
      {
        primaryOrigins,
        primaryHostname: opts.hostname,
        trustedLoopbackMode,
        mutate,
        isDraining: deps.isChannelControlDraining,
      },
    ).stop,
  );

  registerWorkspaceLocalControlRoutes(app, {
    service: localControlService,
    daemonLog,
    mutate,
    safeBody,
    isDaemonDraining: deps.isChannelControlDraining,
    webShellAvailable: Boolean(webShellDir),
    primaryBindHostname: opts.hostname,
    trustedLoopbackMode,
  });

  // Web Shell SPA deep-link fallback — registered AFTER every API route (and
  // just before the error handler) so real routes, including their bearerAuth
  // 401s, always win; only genuine 404 misses fall through to the shell. This
  // is what keeps an attacker-controlled `Accept: text/html` from coaxing the
  // 200 shell out of an authed route.
  if (webShellDir) {
    mountWebShellSpaFallback(
      app,
      webShellDir,
      webShellFrameAncestors,
      opts.clientMcpOverWs === true,
      deps.managedLocalWeb !== undefined,
    );
  }

  installFinalErrorHandler(app);

  if (rateLimiter) {
    setRateLimiter(app, rateLimiter);
  }

  let appDrainComplete = false;
  const disposeSkillsConfigStatus = async () => {
    await Promise.all([
      trustedSkillsConfigStatus.dispose?.(),
      untrustedSkillsConfigStatus.dispose?.(),
    ]);
  };
  if (ownedStandbyPools) {
    serveAppLifecycle.addAppDrain(() => ownedStandbyPools.disposeAll());
  }
  serveAppLifecycle.addAppDrain(disposeSkillsConfigStatus);
  if (
    healthMonitors.loadAdmission ||
    healthMonitors.diskSpace ||
    healthMonitors.hostMemory ||
    healthMonitors.hostResources
  ) {
    serveAppLifecycle.addAppDrain(async () => {
      healthMonitors.dispose();
    });
  }
  if (drainHostedHarness) {
    serveAppLifecycle.addAppDrain(drainHostedHarness);
  } else {
    if (stopHostedPackagePreparation)
      serveAppLifecycle.addAppDrain(stopHostedPackagePreparation);
    if (stopHostedSessionImport)
      serveAppLifecycle.addAppDrain(stopHostedSessionImport);
    if (stopHostedWorkPoll) serveAppLifecycle.addAppDrain(stopHostedWorkPoll);
  }
  serveAppLifecycle.addAppDrain(async () => {
    (
      app.locals as { stopScheduledTaskKeepalive?: () => void }
    ).stopScheduledTaskKeepalive?.();
    const drains = await Promise.allSettled([...retentionStops]);
    const errors = [
      ...new Set([
        ...retentionStopFailures,
        ...drains
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason as unknown),
      ]),
    ];
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Worktree retention drain is incomplete.',
      );
    }
  });
  if (!deps.serveAppLifecycle)
    serveAppLifecycle.addAppDrain(async () => {
      if (appDrainComplete) return;
      const pendingDrains = [
        (app.locals['cleanupDaemonUpdate'] as () => Promise<void>)(),
        standbyBindState?.sealAndWait() ?? Promise.resolve(),
        workspaceManagementHandle.sealAndWait(),
        (
          app.locals as {
            sealAndWaitLiveCoordinator?: () => Promise<void>;
          }
        ).sealAndWaitLiveCoordinator?.() ?? Promise.resolve(),
        archiveCoordinator.sealMaintenanceAndWait(),
        conversationRuntimeActivity?.sealAndWait() ?? Promise.resolve(),
      ];
      const cleanupErrors: unknown[] = [];
      const stopAppResource = (stop: (() => void) | undefined) => {
        try {
          stop?.();
        } catch (error) {
          cleanupErrors.push(error);
        }
      };
      const locals = app.locals as {
        stopMcpAppSandbox?: () => void;
        stopPreviewBridge?: () => void;
        stopScheduledTaskKeepalive?: () => void;
        stopWorkspaceGitState?: () => void;
        stopExtensionGenerationReconciler?: () => void;
        stopSessionAgentOrchestrators?: () => void;
        stopHostedMountHandbacks?: () => void;
      };
      stopAppResource(locals.stopMcpAppSandbox);
      stopAppResource(locals.stopPreviewBridge);
      stopAppResource(locals.stopWorkspaceGitState);
      stopAppResource(locals.stopExtensionGenerationReconciler);
      stopAppResource(locals.stopSessionAgentOrchestrators);
      if (!drainHostedHarness) stopAppResource(locals.stopHostedMountHandbacks);
      stopAppResource(stopSubscriptionAuth);
      stopAppResource(stopWeixinAuth);
      stopAppResource(() => deviceFlowRegistry.dispose());
      stopAppResource(() => rateLimiter?.setDraining(true));
      stopAppResource(() => rateLimiter?.dispose());
      stopAppResource(() => agentHostRateLimiter?.dispose());
      stopAppResource(
        (app.locals as { stopAgentHostRestore?: () => void })
          .stopAgentHostRestore,
      );
      stopAppResource(() => webTerminalRegistry.dispose());
      const drains = await Promise.allSettled(pendingDrains);
      stopAppResource(() => acpHandleRef.current?.dispose());
      const drainFailures = await workspaceManagementHandle.finishDrain?.();
      const errors = [
        ...cleanupErrors,
        ...[...drains]
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason as unknown),
        ...(drainFailures ?? []),
      ];
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Serve app drain is incomplete.');
      }
      appDrainComplete = true;
    });

  return app;
}
