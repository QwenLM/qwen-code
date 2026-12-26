/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  readOperatorSandboxSettings,
  InvalidExecutionSandboxConfigError,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  createServeExecutionSandboxController,
  guardServeSandboxChannelSpawns,
  type ServeExecutionSandboxProbe,
} from './execution-sandbox/guards.js';
import { QWEN_CODE_MANAGED_RUNTIME_ENV } from '@qwen-code/settings/config/acp-channel-fallback.js';
import { createDesktopProjectBridgeOptions } from './desktop-project-bridge-options.js';
import type { SettingScope } from '@qwen-code/settings/config/settings.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
  createSingleFlightDisposer,
  stopSubSessionLaunchers,
} from './runtime-app-shutdown.js';
import {
  createRuntimeHistoryOwners,
  stopUnpublishedBridge,
} from './runtime-history-owners.js';
import {
  resolvePersistedHistoryRuntimeBaseDir,
  resolveSessionRuntimeBaseDir,
} from './session-runtime-base-dir.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import { MANAGED_LOCAL_TELEMETRY_DIR_ENV } from './managed-local-telemetry.js';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as path from 'node:path';
import * as os from 'node:os';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import express, {
  type Application,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { resolveChannelLocale } from './support/utils/channel-locale.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLine,
} from './support/utils/stdioHelpers.js';
import { installStderrTraceDecorator } from './stderr-trace-decorator.js';
import type { PrimaryOriginBootState } from './primary-origin-approval.js';
import {
  isHostedHarnessPullMode,
  validateHostedHarnessProfile,
} from './hosted-harness-profile.js';
import { HOSTED_HARNESS_CAPABILITY_DIGEST_ENV } from './hosted-harness-contract.js';
import {
  TLS_SERVER_AUTH_OID,
  bootParsedLeaf,
  certCoversHost,
  certValidAt,
  issuerRefusedForKeyUsage,
  parseCertChain,
  tlsServerPurposeDefect,
  walkWorkerAnchorPath,
  workerDialHost,
} from './worker-tls-cert-chain.js';
import { loadServingTlsFiles } from './serving-tls-options.js';
import {
  assertServeHostnameNotPortSyntax,
  createRestartWorkspaceValidator,
  isReservedConversationWorkspacePath,
  normalizeServeListenHostname,
  validateDistinctNonNestedWorkspaces,
  validateServeConnectionCaps,
  validateServeTuningBounds,
  WorkspaceDirectoryUnavailableError,
} from './serve-option-validation.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { readSshWorkspace } from './support/serve/ssh-workspace-store.js';
import { acquireSessionScannerWorkerLifecycle } from '@qwen-code/qwen-code-core/services/session-scanner-worker-lifecycle.js';
import {
  acquireInheritedLoaderEnvScrub,
  clearLoaderKeyRejectionReporterIfCurrent,
  scrubInheritedLoaderEnv,
  setLoaderKeyRejectionReporter,
  type LoaderKeyRejectionReporter,
} from '@qwen-code/settings/config/shared-env-keys.js';
import {
  DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
  DEFAULT_MAX_JOURNAL_BYTES,
  DEFAULT_MAX_JOURNAL_EVENTS,
  JOURNAL_GROWTH_HARD_CAP_BYTES,
  type JournalGrowthSessionLimit,
} from '@qwen-code/acp-bridge/replayWindowLimits';
import {
  DEFAULT_RING_SIZE,
  normalizeMaxRingBytes,
  type BridgeEvent,
} from '@qwen-code/acp-bridge/eventBus';
import { resolveSessionRestoreTimeoutMs } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import {
  DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD,
  deriveShardRssHighWaterBytes,
  resolveMaxSessionsPerChild,
} from '@qwen-code/acp-bridge/channelSharding';
import {
  DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
  resolveMaxDetachedRetainedSessions,
} from '@qwen-code/acp-bridge/sessionAttachTuning';
import { MAX_CHANNEL_CONTROL_WORKSPACES } from '@qwen-code/acp-bridge/channelControlTimeouts';
import { assertChannelControlWorkspaceCapacity } from './channel-control-capacity.js';
import {
  resolveIdleAcpReclaimAfterMs,
  type IdleAcpChannelSweeper,
  type IdleAcpReclaimer,
} from './idle-acp-reclamation.js';
import type {
  NdJsonMessageObservation,
  NdJsonQueueSaturationInfo,
} from '@qwen-code/acp-bridge/ndJsonStream';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { getDeviceFlowRegistry } from './auth/device-flow-locals.js';
import { getEnvironmentBeforeLoad } from '@qwen-code/settings/config/environment-snapshot.js';
import {
  consumeServeFastPathRejectedLoaderKeys,
  loadServeFastPathSettings,
  preResolveServeFastPathHomeEnvOverrides,
  createServeFastPathGlobalScopesSnapshotReader,
  type ServeFastPathSettings,
} from './fast-path-settings.js';
import { recordWorkspaceSourcedEnvKeys } from '@qwen-code/settings/config/environment.js';
import { snapshotGeneratedUiModelEnv } from './support/config/generated-ui-settings.js';
import * as mcpProvenance from './run-qwen-serve-mcp-provenance.js';
import {
  createRuntimeEnvironmentExclusions,
  scrubExcludedChildEnvKeys,
} from './runtime-env-exclusions.js';
import { MANAGED_LOCAL_ENV_EXCLUSIONS_ENV } from '@qwen-code/settings/config/managed-env-exclusions.js';
import {
  resolveMaxRegisteredWorkspaces,
  resolveWorkspaceInputs,
} from './workspace-inputs.js';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import type { SharedSessionReaper } from '@qwen-code/acp-bridge/sharedSessionReaper';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import {
  formatMemoryBudgetStderr,
  resolveDaemonMemoryBudget,
  serveJournalGrowthPoolMb,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import {
  createChildHeapPolicy,
  type ChildHeapPolicy,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import type {
  TelemetryRuntimeConfig,
  TelemetrySettings,
} from '@qwen-code/qwen-code-core';
// Named subpath: the core barrel pulls shell/glob/chokidar into the serve
// pre-listen static closure.
import {
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core/conversationsRuntimeMarker';
import { MEMORY_PROJECT_SCOPES } from '@qwen-code/qwen-code-core/memoryScopes';
import { createSameHostBridgeOptions } from './same-host-bridge-options.js';
// Dynamic-imported below (not at module scope) so the serve fast-path bundle
// closure check doesn't trace create-sub-session's transitive deps through
// the run-qwen-serve chunk. The launcher is only needed after listen().
import { PathMutexRegistry } from './fs/path-mutex-registry.js';
import { isDeepHealthQuery } from './health-query.js';
import {
  hostAssignsIpv6Loopback,
  isOwnInterfaceAddress,
} from './local-bind-addresses.js';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';
import { RUNTIME_STARTUP_CANCELLED_MESSAGE } from './runtime-startup-errors.js';
import {
  installSelfOriginStripMiddleware,
  installRemoteSelfOriginMiddleware,
} from './server/self-origin.js';
import { resolveWebShellDir } from './web-shell-resolver.js';
import { resolveRemoteServeToken } from './serve-token.js';
import {
  printRemoteQuickstart,
  tokenQrNoEffectReason,
} from './remote-quickstart.js';
import { acpChildExtraArgs } from './acp-child-extra-args.js';
import {
  allowOriginCors,
  bearerAuth,
  denyBrowserOriginCors,
  findNonLoopbackHttpOrigin,
  hostAllowlist,
  isTrustedLoopbackMode,
  parseAllowOriginPatterns,
} from './auth.js';
import type { LocalControlService } from './local-control/index.js';
import type { RemoteAccessService } from './remote-access.js';
import { isRemoteOAuthPreAuthPath } from './remote-oauth/csrf.js';
import type { RemoteOAuthRuntime } from './remote-oauth/routes.js';
import {
  createPermissionAuditPublisher,
  PermissionAuditRing,
} from './permission-audit.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import { initDaemonLogger, type DaemonLogger } from './daemon-logger.js';
import { resolveDaemonLogBaseDirForRun } from './daemon-log-base-dir.js';
import {
  createDeferredChannelWebhookAuth,
  isChannelWebhookRequest,
  loadChannelWebhookConfigRuntime,
  type DeferredChannelWebhookAuthenticator,
} from './deferred-channel-webhook-auth.js';
import {
  applyDiskSpaceToIssues,
  createManagedDiskSpaceSource,
  type DiskSpaceSnapshot,
} from './disk-space-monitor.js';
import {
  applyHostMemoryToIssues,
  createManagedHostMemorySource,
  readDaemonTreeRssBytes,
  type HostMemorySnapshot,
} from './host-memory-monitor.js';
import {
  applyHostResourceLimitsToIssues,
  createManagedHostResourceLimitsSource,
  type HostResourceLimitsSnapshot,
} from './host-resource-limits.js';
import {
  getAdvertisedServeFeatures,
  getServeProtocolVersions,
  isSessionPrRefreshEnabledByEnv,
  SERVE_CAPABILITY_REGISTRY,
} from './capabilities.js';
import {
  formatStandbyCapabilitiesFeatures,
  PR1_STANDBY_CAPABILITY_FLAGS,
} from './standby-capabilities.js';
import type {
  PendingDirectBindRequest,
  StandbyBindStateReader,
} from './routes/standby-control.js';
import {
  reclaimDetachedSessionsUnderMemoryPressure,
  summarizeManagedChildMemory,
} from './daemon-memory-pressure.js';
import {
  getGitAvailability,
  primeGitAvailability,
} from './git-availability.js';
import {
  createHostCapabilitiesProbe,
  type HostCapabilities,
} from './host-capabilities.js';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '@qwen-code/acp-bridge/externalToolGuard';
import {
  CAPABILITIES_SCHEMA_VERSION,
  type CapabilitiesEnvelope,
  type ServeAuthProviderInstallResult,
  type ServeOptions,
  type ServeChannelSelection,
  type ChannelWebhookConfigSource,
} from './types.js';
import type { LoadAdmissionMonitor } from './load-admission.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type {
  WorkspaceGenerationGuard,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';
import type { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import type { RequestedSessionIdAdmission } from './session-id-admission.js';
import type {
  DaemonTrustPolicySnapshot,
  DaemonWorkspaceTrustDecision,
} from './support/config/daemon-trust-policy.js';
import type {
  WorkflowTrustAdmission,
  WorkflowTrustPolicyPublication,
} from './workflow-ancestor-trust.js';
import {
  isManagedScratchChild,
  prepareManagedScratchRoot,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from './managed-scratch-workspace.js';
import { ConversationRuntimeOwnershipError } from './conversations/conversation-runtime-errors.js';
import { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { readEnvironmentVariable } from '@qwen-code/settings/config/storage-paths-lite.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './live/types.js';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';
import {
  workspaceRegistrationId,
  type WorkspaceRegistrationStore,
} from './workspace-registration-store.js';
import type { PermissionPolicy } from '@qwen-code/acp-bridge';
import type {
  BridgeOptions,
  ChannelDeliveryHandler,
  ChannelDeliveryHostResult,
  ChannelDeliverySingleHostResult,
  ChannelDeliveryTarget,
  CurrentSessionScheduledTaskCreateHandler,
  ExternalToolGuardHandler,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { getServeHost } from './host.js';
import {
  disposeRateLimiters,
  getRateLimitRejectedTotal,
  setRateLimiter,
} from './rate-limit.js';
import { installRateLimiter } from './server/rate-limiter-setup.js';
import { enableSocketKeepalive } from './socket-keepalive.js';
import type { AcpHttpHandle } from './acp-http/index.js';
import { resolveAcpHttpEnabled } from './acp-http-enabled.js';
import {
  createBranchWorktreeRecoveryTracker,
  createBranchWorktreeRecoveryScheduler,
} from './branch-worktree-recovery-tracker.js';
import {
  createLazyDaemonStatusProvider,
  createLazyWorkspaceProvidersStatusProvider,
  createDeferredWorkspaceSkillsStatusProvider,
} from './lazy-workspace-providers.js';
import type { ChannelManagementService } from './channel-management-service.js';
import {
  hasPendingForgetClaimsForApp,
  isWorktreeRetentionFlushError,
  isWorktreeRetentionUncertainTeardownError,
  shutdownWorkspaceBridgesAndDrainRetention,
} from './server/workspace-shutdown.js';
import {
  allowOriginMode,
  buildBootstrapDaemonStatusHealthResponse,
  listenerMaxConnections,
  parseDaemonStatusQuery,
  positiveFiniteOrNull,
  pushChannelRestoreIssues,
  resolveWriterIdleBudgetMs,
  sseListenerCapsForStatus,
  sseMaxConnections,
  summarizeNativeScannerHealth,
  toDaemonStatusMemoryLimits,
  type DaemonStatusIssue,
  type DaemonPerfSnapshot,
  type DaemonStartupSnapshot,
  type DaemonStatusResponse,
} from './daemon-status.js';
import { getSseOccupancy } from './sse-occupancy.js';
import {
  aggregateManagedChildResources,
  buildDaemonPerfSnapshot,
  createDaemonPerfCounters,
  DaemonMetricsRing,
  dedupeManagedRuntimesByBridge,
} from './daemon-metrics-ring.js';
import {
  defaultModelRouteHealthBaselinePath,
  ModelRouteHealthTracker,
} from './model-route-health.js';
import { DaemonInFlightTracker } from './server/in-flight-tracker.js';
import { computeCpuPercent } from './support/runtime/cpu-percent.js';
import { createLargePipeFrameObserver } from './large-pipe-frame-observer.js';
import type {
  ChannelWorkerSupervisor,
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import { loadableCertificates } from './pem-certificate-blocks.js';
import { QWEN_SERVER_TOKEN_ENV } from './channel-worker-env.js';
import { ChannelWebhookEnqueueError } from './channel-webhook-ipc.js';
import {
  ChannelDeliveryError,
  isChannelDeliveryError,
  type ChannelDeliveryErrorCode,
} from './support/runtime/channel-delivery-ipc.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  normalizeWorkerDiagnostic,
  sanitizeWorkerDiagnostic,
  type WorkerDiagnosticRedactionOptions,
} from './channel-worker-diagnostics.js';
import { channelSelectionNames } from './channel-selection.js';
import {
  createChannelRestoreFailures,
  type ChannelRestoreFailure,
} from './channel-restore-failures.js';
import {
  buildLateChannelRestoreFailures,
  buildPendingChannelWorkerControl,
  buildPendingChannelWorkerSnapshot,
  buildPendingChannelWorkerSnapshots,
  createBackgroundChannelStarter,
  projectPendingChannelWorkerSnapshots,
  runChannelWorkerTlsTrustCheck,
  type BackgroundChannelStarter,
} from './channel-startup.js';
import {
  resolveChannelWorkspaceGroups,
  type ChannelWorkspaceGroup,
  type ChannelWorkspaceGroupingSkip,
} from './channel-workspace-grouping.js';
import {
  resolveStartupChannelSelection,
  type StartupChannelDiagnostic,
} from './channel-startup-restore.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerManager,
  ChannelWorkerSetResult,
  ChannelWorkerStopResult,
  CreateChannelWorkerManagerOptions,
} from './channel-worker-manager.js';
import {
  finalizeStartupProfile,
  profileCheckpoint,
} from './support/utils/startupProfiler.js';
import type {
  ServiceInfo,
  ServiceInfoWorker,
} from './support/commands/channel/pidfile.js';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import { isBrowserAutomationMcpAvailable } from './cdp-mcp-command.js';
import {
  ACCESS_LOG_CONTROLLER_LOCAL,
  type AccessLogAppLocals,
} from './server/access-log.js';
import {
  setDeferredRuntimeRequestTiming,
  type DeferredRuntimeRequestTiming,
} from './server/request-helpers.js';
import {
  DAEMON_DISCOVERY_VERSION,
  buildDaemonDiscoveryManagedLocal,
  createDaemonDiscoveryTracker,
  currentPidNamespace,
  daemonDiscoveryUrl,
  discoveryWorkspaceCwds,
  resolveDaemonDiscoveryDir,
  startupWorkspaceCwds,
} from './daemon-discovery.js';
import { consumeExecveProcessStartedAt } from './daemon-identity.js';

// Reverse MCP channel; enabled only by explicit option or env opt-in.
const QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV = 'QWEN_SERVE_CLIENT_MCP_OVER_WS';
// CDP tunnel; default-on for Chrome-extension origins or explicit env opt-in.
const QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV = 'QWEN_SERVE_CDP_TUNNEL_OVER_WS';
const QWEN_SERVE_PROMPT_DEADLINE_MS_ENV = 'QWEN_SERVE_PROMPT_DEADLINE_MS';
const QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV =
  'QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS';
const SHUTDOWN_FORCE_CLOSE_MS = 5_000;
const DAEMON_LOG_FORCED_FLUSH_BUDGET_MS = 250;
const DEFAULT_LIVE_DISCOVERY_RETRY_MS = 5_000;
// Must match workspace-runtime-coordinator ENSURE_KEEP_ALIVE_MS. Defined
// here so the serve pre-listen graph does not statically import that module.
const ENSURE_KEEP_ALIVE_MS = 10 * 60_000;

function deepestErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  let deepest: Error = err;
  while (deepest.cause instanceof Error) {
    deepest = deepest.cause;
  }
  return deepest.message;
}

function channelDeliveryPublicError(code: ChannelDeliveryErrorCode): string {
  switch (code) {
    case 'channel_worker_unavailable':
      return 'Channel worker is unavailable.';
    case 'channel_delivery_timeout':
      return 'Channel delivery timed out.';
    case 'channel_delivery_invalid':
      return 'Channel delivery is invalid.';
    case 'channel_delivery_rejected':
      return 'Channel delivery was rejected.';
    case 'channel_delivery_queue_full':
      return 'Channel delivery queue is full.';
    case 'channel_delivery_failed':
      return 'Channel delivery failed.';
    default:
      return 'Channel delivery failed.';
  }
}

export function createBoundChannelDeliveryHandler(
  boundWorkspace: string,
  getManager: () => ChannelWorkerManager | undefined,
  authorizations: ChannelDeliveryAuthorizationStore,
  daemonLog?: Pick<DaemonLogger, 'warn'>,
  diagnosticRedaction: WorkerDiagnosticRedactionOptions = {
    workerEnv: {},
  },
  runtimeBaseDir?: string,
): ChannelDeliveryHandler {
  return async (info): Promise<ChannelDeliveryHostResult> => {
    // Another daemon or cron_delete can change the task outside this store.
    const { sessionId, taskId } = info;
    let taskAllowsFinal = true;
    if (info.stage === 'final' && taskId) {
      const core = await loadCoreRuntime();
      taskAllowsFinal = await core.Storage.runWithResolvedRuntimeBaseDir(
        runtimeBaseDir ?? core.Storage.getRuntimeBaseDir(),
        () =>
          core.isCronDeliveryCurrent(
            boundWorkspace,
            sessionId,
            taskId,
            'targets' in info ? info.targets : [info.target],
          ),
      );
    }
    const authorized =
      taskAllowsFinal && authorizations.consume(boundWorkspace, info);
    const failed = (
      deliveryId: string,
      code: ChannelDeliveryErrorCode,
      error: string,
      target?: ChannelDeliveryTarget,
      diagnostic?: unknown,
    ): ChannelDeliverySingleHostResult => {
      writeDaemonLifecycleBestEffort(() => {
        if (!daemonLog) return;
        let diagnosticText: string | undefined;
        if (diagnostic !== undefined) {
          const message =
            diagnostic instanceof Error
              ? diagnostic.message
              : String(diagnostic);
          const sanitized = sanitizeWorkerDiagnostic(
            message,
            512,
            diagnosticRedaction,
          );
          const targetId = normalizeWorkerDiagnostic(target?.id ?? '');
          diagnosticText = sanitizeLogText(
            targetId.length > 0
              ? sanitized.replaceAll(targetId, '<redacted>')
              : sanitized,
            512,
          );
        }
        daemonLog.warn('channel delivery failed', {
          sessionId: info.sessionId,
          deliveryId,
          source: info.source,
          ...(target ? { channelName: target.channelName } : {}),
          ...(authorized && info.source === 'scheduled'
            ? { taskId: info.taskId, firedAt: info.firedAt }
            : {}),
          code,
          ...(diagnosticText ? { diagnostic: diagnosticText } : {}),
        });
      });
      return { status: 'failed', code, error };
    };
    if (!authorized) {
      return failed(
        info.deliveryId,
        'channel_delivery_invalid',
        'Channel delivery is not authorized.',
        'targets' in info ? undefined : info.target,
      );
    }

    const empty = info.text.trim().length === 0;
    const deliver = async (
      deliveryId: string,
      target: ChannelDeliveryTarget,
    ): Promise<ChannelDeliverySingleHostResult> => {
      if (empty) return { status: 'skipped' };

      try {
        const manager = getManager();
        if (!manager) {
          return failed(
            deliveryId,
            'channel_worker_unavailable',
            'Channel worker is not running.',
            target,
          );
        }
        await manager.deliverChannelMessage(boundWorkspace, {
          deliveryId,
          channelName: target.channelName,
          target: { type: target.type, id: target.id },
          text: info.text,
          ...(info.replyStarts ? { replyStarts: info.replyStarts } : {}),
        });
        return { status: 'delivered' };
      } catch (err) {
        return isChannelDeliveryError(err)
          ? failed(
              deliveryId,
              err.code,
              channelDeliveryPublicError(err.code),
              target,
              err,
            )
          : failed(
              deliveryId,
              'channel_delivery_failed',
              'Channel delivery failed.',
              target,
              err,
            );
      }
    };

    if ('targets' in info) {
      const results = [];
      // Reuse one slot in the workspace worker for this scheduled fire.
      for (const target of info.targets) {
        const deliveryId = randomUUID();
        results.push({
          deliveryId,
          channelName: target.channelName,
          ...(await deliver(deliveryId, target)),
        });
      }
      return { status: 'batch', results };
    }
    return deliver(info.deliveryId, info.target);
  };
}

async function flushDaemonLogBounded(
  daemonLog: DaemonLogger,
  budgetMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      daemonLog.flush().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeDaemonLifecycleBestEffort(write: () => void): void {
  try {
    write();
  } catch {
    // Best-effort lifecycle diagnostics must not make shutdown throw.
  }
}

function daemonPipeDirection(
  direction: NdJsonMessageObservation['direction'],
): 'inbound' | 'outbound' {
  switch (direction) {
    case 'sent':
      return 'outbound';
    case 'received':
      return 'inbound';
    default: {
      const exhaustive: never = direction;
      return exhaustive;
    }
  }
}

// Daemon Status metrics ring: seal one bucket every SAMPLE_MS and retain
// CAPACITY of them (5s × 180 ≈ 15 min of history), matching the dashboard's
// own 5s poll so each poll surfaces roughly one fresh bucket.
const DAEMON_METRICS_SAMPLE_MS = 5_000;
const DAEMON_METRICS_CAPACITY = 180;

// `process.cpuUsage()` can throw in restricted containers that lack the
// syscall; return null so the sampler can skip the delta (and leave its
// baseline untouched) rather than treating a failed read as zero usage —
// which would turn the next successful read's since-start total into a spike.
function safeCpuUsage(): NodeJS.CpuUsage | null {
  try {
    return process.cpuUsage();
  } catch {
    return null;
  }
}
const DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS = 120_000;
// Let the first /health response flush before evaluating the runtime graph.
const FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS = 50;
// Keep manual/non-probed starts moving; health probes cancel this fallback.
const FAST_PATH_RUNTIME_START_FALLBACK_MS = 500;
// Cap parked pre-transport upgrades: the park is pre-auth, so without a cap
// an unauthenticated peer could hold one connection slot per upgrade for the
// whole boot window.
const PRE_TRANSPORT_UPGRADE_HOLD_MAX = 32;
// Cap the bytes accumulated from a parked upgrade socket into its replay
// head. A pipelined first frame must survive the park, but a peer flooding
// the held socket is dropped instead of buffered without bound.
const PRE_TRANSPORT_UPGRADE_HEAD_MAX = 64 * 1024;
const RUNTIME_STARTUP_TIMEOUT_ENV = 'QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS';
const DEFAULT_MAX_SESSIONS = 128;
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 5 * 60_000;
const WORKSPACE_SETTING_SCOPE = 'Workspace' as SettingScope;

type RunQwenServeOptions = Omit<ServeOptions, 'token' | 'workspace'> & {
  token?: string;
  workspace?: string | string[];
  requireWebShell?: boolean;
};
type WorkspaceSettingsWrites =
  import('./workspace-service/types.js').WorkspaceSettingsWrites;
type PersistDisabledSkillsBatchResult =
  import('./workspace-service/types.js').PersistDisabledSkillsBatchResult;
type PersistUserSkillsActivationResult =
  import('./workspace-service/types.js').PersistUserSkillsActivationResult;
type ServeWorkspaceSkillStatus =
  import('@qwen-code/acp-bridge/status').ServeWorkspaceSkillStatus;

function isPositiveIntegerMs(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isNonNegativeIntegerOrInfinity(value: number): boolean {
  return (
    value === Number.POSITIVE_INFINITY ||
    (Number.isFinite(value) && Number.isInteger(value) && value >= 0)
  );
}

function deriveDefaultMaxTotalSessions(
  maxSessionsPerWorkspace: number | undefined,
  workspaceCount: number,
  maxRegisteredWorkspaces: number,
): number | undefined {
  // Keep the legacy session-policy threshold independent of registration defaults.
  if (maxRegisteredWorkspaces > 25) return 800;
  if (workspaceCount <= 1) return undefined;
  const perWorkspace = maxSessionsPerWorkspace ?? DEFAULT_MAX_SESSIONS;
  if (perWorkspace === 0 || perWorkspace === Number.POSITIVE_INFINITY) {
    return undefined;
  }
  return perWorkspace * workspaceCount;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const MAX_PORT_ATTEMPTS = 10;

/**
 * Resolve a positive-integer millisecond value from an env var.
 * Returns `undefined` when the var is absent (caller falls back to the
 * CLI option / `ServeOptions` field), throws when the var is present
 * but malformed so a typo fails the boot loudly instead of silently
 * disabling the deadline.
 */
function parseDeadlineEnv(
  envName: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  // Don't early-return on empty/whitespace: `Number('')` and
  // `Number(' ')` both yield `0`, which the positive-integer check
  // below rejects with the standard error message. Silently treating
  // `QWEN_SERVE_PROMPT_DEADLINE_MS=" "` as "not set" would let a
  // shell-substitution typo slip past.
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!isPositiveIntegerMs(parsed)) {
    throw new Error(
      `Invalid ${envName}="${raw}": must be a positive integer (milliseconds).`,
    );
  }
  return parsed;
}

function envFlagDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '0' || normalized === 'false';
}

function hasChromeExtensionOrigin(origins: readonly string[] | undefined) {
  return (
    origins?.some((origin) =>
      origin.trim().toLowerCase().startsWith('chrome-extension://'),
    ) === true
  );
}

export function resolveDaemonLocalSessionTraceDir(
  profile: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return profile === 'hosted-harness'
    ? env[MANAGED_LOCAL_TELEMETRY_DIR_ENV]?.trim() || undefined
    : undefined;
}

export function createDaemonTelemetryRuntimeConfig(
  telemetry: TelemetrySettings,
  cliVersion: string,
  daemonSessionId: string,
  defaults: {
    otlpEndpoint: string;
    telemetryTarget: NonNullable<TelemetrySettings['target']>;
    localSessionTraceDir?: string;
  },
): TelemetryRuntimeConfig {
  return {
    getTelemetryEnabled: () => telemetry.enabled ?? false,
    getTelemetryOtlpEndpoint: () =>
      telemetry.otlpEndpoint ?? defaults.otlpEndpoint,
    getTelemetryOtlpProtocol: () => telemetry.otlpProtocol ?? 'grpc',
    getTelemetryOtlpTracesEndpoint: () => telemetry.otlpTracesEndpoint,
    getTelemetryOtlpLogsEndpoint: () => telemetry.otlpLogsEndpoint,
    getTelemetryOtlpMetricsEndpoint: () => telemetry.otlpMetricsEndpoint,
    getTelemetryTarget: () => telemetry.target ?? defaults.telemetryTarget,
    getTelemetryOutfile: () => telemetry.outfile,
    getTelemetryIncludeSensitiveSpanAttributes: () =>
      telemetry.includeSensitiveSpanAttributes ?? false,
    getTelemetryResourceAttributes: () => ({
      'service.instance.id': daemonSessionId,
      ...(telemetry.resourceAttributes ?? {}),
    }),
    getTelemetryMetricsIncludeSessionId: () =>
      telemetry.metrics?.includeSessionId ?? false,
    getTelemetryResourceAttributeWarnings: () =>
      telemetry.resourceAttributeWarnings ?? [],
    getCliVersion: () => cliVersion,
    getSessionId: () => daemonSessionId,
    isInteractive: () => false,
    getOutboundCorrelationPropagateTraceContext: () => false,
    getLocalSessionTraceDir: () => defaults.localSessionTraceDir,
  };
}

/**
 * Boot-time policy validation error. The catch block in `runQwenServe`
 * matches with `instanceof InvalidPolicyConfigError` to distinguish
 * operator-misconfiguration (rethrow → fail boot loudly) from
 * settings-read failures (fall back to defaults).
 */
export class InvalidPolicyConfigError extends Error {
  override readonly name = 'InvalidPolicyConfigError';
  constructor(message: string) {
    super(message);
  }
}

/**
 * Parse + validate the `policy.*` section of merged daemon settings.
 * Returns the resolved `permissionPolicy` /
 * `permissionConsensusQuorum` for `BridgeOptions`, or throws
 * `InvalidPolicyConfigError` for operator misconfiguration.
 *
 * - `permissionStrategy` must be one of the four `PermissionPolicy`
 *   literals if present.
 * - `consensusQuorum` must be a positive integer if present.
 * - When `consensusQuorum` is set but `permissionStrategy` is not
 *   `'consensus'`, the override is silently ignored — emit a
 *   stderr warning so the operator notices.
 *
 * The mismatch warning runs through `onWarning` so tests can
 * capture it; production passes `writeStderrLine`.
 *
 * The runtime valid-policy set is derived from
 * `SERVE_CAPABILITY_REGISTRY.permission_mediation.modes` (single
 * source of truth) instead of repeating the four literals.
 */
export function validatePolicyConfig(
  policyConfig: {
    permissionStrategy?: unknown;
    consensusQuorum?: unknown;
  } = {},
  onWarning: (message: string) => void = writeStderrLine,
): {
  permissionPolicy: PermissionPolicy | undefined;
  permissionConsensusQuorum: number | undefined;
} {
  // Derive from the capability registry so the runtime set, the
  // settings schema enum, the `PermissionPolicy` union, and the
  // capability advertisement all stay aligned through a single
  // edit point. The cast asserts every `modes` entry is a
  // `PermissionPolicy` — TypeScript's `satisfies Record<string,
  // ServeCapabilityDescriptor>` on the registry doesn't narrow
  // `modes` to the union, so the assertion is necessary here. The
  // `permissionMediation.test.ts` capability-suite asserts the
  // modes list is exhaustive over `PermissionPolicy`, providing
  // the runtime guarantee.
  const validSet: ReadonlySet<string> = new Set<string>(
    SERVE_CAPABILITY_REGISTRY.permission_mediation.modes,
  );
  const permissionStrategy = policyConfig.permissionStrategy;
  const consensusQuorum = policyConfig.consensusQuorum;
  if (
    permissionStrategy !== undefined &&
    (typeof permissionStrategy !== 'string' ||
      !validSet.has(permissionStrategy))
  ) {
    throw new InvalidPolicyConfigError(
      `qwen serve: invalid policy.permissionStrategy ` +
        `"${String(permissionStrategy)}"; must be one of ` +
        `${Array.from(validSet).join(', ')}`,
    );
  }
  if (
    consensusQuorum !== undefined &&
    (typeof consensusQuorum !== 'number' ||
      !Number.isInteger(consensusQuorum) ||
      consensusQuorum < 1)
  ) {
    throw new InvalidPolicyConfigError(
      `qwen serve: invalid policy.consensusQuorum ` +
        `${String(consensusQuorum)}; must be a positive integer`,
    );
  }
  // When consensusQuorum is set but the active strategy doesn't
  // use it, drop the value so the public contract matches the
  // warning. Operators reading the warning at boot now see
  // consistent behavior all the way down.
  const consensusQuorumActive =
    consensusQuorum !== undefined && permissionStrategy === 'consensus';
  if (consensusQuorum !== undefined && permissionStrategy !== 'consensus') {
    onWarning(
      'qwen serve: policy.consensusQuorum is set but ' +
        'policy.permissionStrategy is not "consensus"; the override will ' +
        'be ignored.',
    );
  }
  return {
    permissionPolicy: permissionStrategy as PermissionPolicy | undefined,
    permissionConsensusQuorum: consensusQuorumActive
      ? consensusQuorum
      : undefined,
  };
}

/**
 * Wrap raw IPv6 literals in brackets so the printed URL is a valid RFC 3986
 * authority. `host:port` is ambiguous when host contains `:`, so the URL
 * form requires `[host]:port` for IPv6. Pass-through for IPv4 and DNS
 * names. Already-bracketed input is left alone.
 *
 * RFC 6874 also requires the `%` in an IPv6 zone identifier (e.g.
 * `fe80::1%lo0`) to be percent-encoded as `%25` so the printed URL is
 * copy-paste-valid. We do that on raw IPv6 only — already-bracketed
 * input is the operator's responsibility (don't double-encode if they
 * pre-formed the URL part themselves).
 */
function formatHostForUrl(host: string): string {
  if (host.startsWith('[')) return host;
  if (host.includes(':')) {
    const encoded = host.includes('%') ? host.replace(/%/g, '%25') : host;
    return `[${encoded}]`;
  }
  return host;
}

function workspaceRuntimeEffectiveEnv(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): Readonly<NodeJS.ProcessEnv> {
  if (runtime.env.mode === 'runtime-overlay') {
    return runtime.env.effectiveEnv ?? {};
  }
  return runtime.env.effectiveEnv ?? daemonEnv;
}

function canonicalIpLiteral(host: string): string | undefined {
  const inner =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  try {
    const hostname = new URL(
      `http://${inner.includes(':') ? `[${inner}]` : inner}`,
    ).hostname;
    const canonical =
      hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;
    return isIP(canonical) === 0 ? undefined : canonical;
  } catch {
    return undefined;
  }
}

export function formatChannelWorkerDaemonUrl(
  host: string,
  port: number,
  tls = false,
  ipv6LoopbackAssigned: boolean = hostAssignsIpv6Loopback(),
): string {
  const scheme = tls ? 'https' : 'http';
  const normalized = host.trim().toLowerCase();
  const canonicalIp = canonicalIpLiteral(normalized);
  // R7-7: the loopback an IPv6 wildcard bind is dialled back on follows what
  // the host ASSIGNS, not the bind spelling. Node keeps such sockets
  // dual-stack (libuv pins `IPV6_V6ONLY=0` unless `ipv6Only` is requested,
  // so `net.ipv6.bindv6only` never reaches this listener), so both loopbacks
  // usually reach it — but an IPv4-less host has only `::1`, and a host that
  // binds `::` while its loopback carries no `::1` (e.g.
  // `net.ipv6.conf.lo.disable_ipv6=1`) has only `127.0.0.1`. The old
  // spelling-based rule handed the latter `[::1]`, and the first worker's
  // `fetch failed` exited the daemon. Explicit `::`/`[::]` and
  // `0.0.0.0` keep their spelling-based family mapping: those binds fail
  // loud when their family is unavailable, so the spelling cannot lie about
  // them. An EMPTY --hostname never reaches here: runQwenServe refuses it as
  // operator error before any listener exists, so there is no empty-host
  // branch to keep in sync with the socket family.
  const v6Loopback = ipv6LoopbackAssigned
    ? `${scheme}://[::1]:${port}`
    : `${scheme}://127.0.0.1:${port}`;
  if (canonicalIp === '::') {
    return v6Loopback;
  }
  // The v4 wildcard's IPv4-mapped spelling `::ffff:0.0.0.0` canonicalizes to
  // `::ffff:0:0` (WHATWG URL serializes the mapped form by dropping the
  // dotted quad), so it matches neither wildcard above. Node binds it as a
  // WORKING wildcard (R14-2): measured on this Node, the socket reports
  // family IPv6 yet serves v4 loopback — `dial 127.0.0.1` -> ok while
  // `dial ::1` -> ECONNREFUSED — so it maps to v4 loopback, NOT `[::1]`,
  // and an operator who copied the address from `ss`/`netstat` (which render
  // v4 connections on dual-stack sockets as `::ffff:...`) gets channels
  // that start instead of a boot refusal.
  if (canonicalIp === '0.0.0.0' || canonicalIp === '::ffff:0:0') {
    return `${scheme}://127.0.0.1:${port}`;
  }
  return `${scheme}://${formatHostForUrl(host)}:${port}`;
}

/**
 * Refuse a channel boot whose worker URL this host cannot answer.
 *
 * Workers run on the daemon's own machine and dial the address it actually
 * bound. Loopback is not a fallback: `--hostname 192.168.1.100` binds that
 * socket ONLY, so a worker sent to `127.0.0.1` gets `ECONNREFUSED`. A bind
 * this host cannot certify as its own — a DNS name, or a literal on no local
 * interface — passes every other boot check and then throws inside each
 * worker: the first one's failure exits the daemon, and channels added later
 * restart-loop while `/health` stays green. Name it once, at boot.
 */
export function assertChannelWorkerDaemonUrlIsLocal(
  workerDaemonUrl: string,
  hostname: string,
): void {
  let host: string;
  try {
    host = new URL(workerDaemonUrl).hostname;
  } catch {
    // A zone-scoped bind (`fe80::1%eth0`) arrives percent-encoded and WHATWG
    // URL rejects zone IDs outright, so the worker pipeline cannot carry it
    // even though this host answers on the address — refuse with the named
    // boot diagnostic instead of a raw ERR_INVALID_URL.
    throw new Error(
      `Channels cannot start: --hostname "${hostname}" cannot be carried in ` +
        `a worker URL (a zone-scoped address has no spelling the URL parser ` +
        `accepts). Bind to loopback, to the wildcard (0.0.0.0 / ::), or to ` +
        `a zone-less literal address of one of this machine's interfaces.`,
    );
  }
  if (isLoopbackBind(host)) return;
  if (isOwnInterfaceAddress(host)) return;
  throw new Error(
    `Channels cannot start: --hostname "${hostname}" is not a loopback bind ` +
      `and does not name an address on this host, so channel workers have no ` +
      `local URL to reach the daemon on. Bind to loopback, to the wildcard ` +
      `(0.0.0.0 / ::), or to a literal address of one of this machine's ` +
      `interfaces.`,
  );
}

export interface WorkerTlsTrustFailure {
  code: string;
  message: string;
}

const WORKER_TLS_TRUST_PROBE = `
import { isIP } from 'node:net';
import * as tls from 'node:tls';
const url = new URL(process.argv[1]);
const timeoutMs = Number(process.argv[2]);
const hostname = url.hostname.replace(/^\\[|\\]$/g, '');
let socket;
let settled = false;
const finish = (result) => {
  if (settled) return;
  settled = true;
  process.stdout.write(JSON.stringify(result));
  socket?.destroy();
};
try {
  socket = tls.connect({
    host: hostname,
    port: Number(url.port || '443'),
    rejectUnauthorized: true,
    ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
  }, () => finish({ ok: true }));
  socket.once('error', (error) => finish({
    ok: false,
    code: error.code ?? 'WORKER_TLS_VERIFY_FAILED',
    message: error.message,
  }));
  socket.setTimeout(timeoutMs, () => finish({
    ok: false,
    code: 'WORKER_TLS_VERIFY_TIMEOUT',
    message: 'TLS verification probe timed out.',
  }));
} catch (error) {
  finish({
    ok: false,
    code: error.code ?? 'WORKER_TLS_VERIFY_FAILED',
    message: error.message,
  });
}
`;

export async function verifyWorkerTlsTrust(opts: {
  daemonUrl: string;
  caCertPath: string;
  timeoutMs?: number;
}): Promise<WorkerTlsTrustFailure | undefined> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  return new Promise((resolve) => {
    execFile(
      getJsInterpreterCommand(import.meta.url).command,
      [
        '--input-type=module',
        '--eval',
        WORKER_TLS_TRUST_PROBE,
        opts.daemonUrl,
        String(timeoutMs),
      ],
      {
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: opts.caCertPath,
        },
        encoding: 'utf8',
        timeout: timeoutMs + 1_000,
      },
      (error, stdout) => {
        try {
          const result = JSON.parse(stdout) as
            | { ok: true }
            | { ok: false; code: string; message: string };
          resolve(result.ok ? undefined : result);
        } catch {
          const failure = error as NodeJS.ErrnoException | null;
          resolve({
            code:
              failure?.code != null
                ? String(failure.code)
                : 'WORKER_TLS_VERIFY_FAILED',
            message: failure?.message ?? 'TLS verification probe failed.',
          });
        }
      },
    );
  });
}

/**
 * Two TLS misconfigurations boot green and break only the channel workers:
 * a serving cert that is not its own trust anchor (workers fail
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE`) and one whose SANs do not cover the
 * loopback host workers dial (`ERR_TLS_CERT_ALTNAME_INVALID`). In both cases
 * the daemon listens, browsers connect and `/health` stays green while every
 * worker restart-loops, so name them at boot the way the expiry guard does.
 */
export function describeWorkerTlsTrustGaps(opts: {
  cert: Buffer;
  certPath: string;
  /** Existing source file for loader inspection; omit for in-memory callers. */
  certSourcePath?: string;
  daemonUrl: string;
  operatorCaCertPath?: string;
  /** Existing operator source file for loader inspection. */
  operatorCaCertSourcePath?: string;
  /**
   * Contents of `operatorCaCertPath`, when it was readable. A path alone says
   * nothing — a typo'd, unrelated or unloadable NODE_EXTRA_CA_CERTS anchors
   * exactly as little as no CA at all, and treating "the variable is set" as
   * coverage is what silenced the warning in the cases it was written for.
   */
  operatorCaCert?: Buffer;
  /**
   * The error code from reading `operatorCaCertPath`, when the read failed.
   * Passing the path through as if its contents had been inspected is how the
   * gap below came to assert an unknowable content fact ("does not carry a
   * certificate that anchors it") and prescribe an action the operator had
   * already taken, when the file holds exactly the issuing CA and only its
   * permissions are wrong.
   */
  operatorCaCertReadError?: string;
}): string[] {
  // A serving file is routinely a fullchain (leaf + issuing CA in one PEM),
  // and the supervisor injects the whole file as the workers'
  // NODE_EXTRA_CA_CERTS — so the trust question is about the file, not about
  // its first block alone.
  const chain = parseCertChain(opts.cert);
  // The leaf is whatever BOOT parsed, not whatever the loose split matched
  // first. `parseCertChain`'s regex is unanchored, so an indented leading
  // block — prose to the column-0 readers, i.e. to `new X509Certificate` here
  // and to the workers' loader — still matched it, and every leaf-dependent
  // check below (SAN gap, expiry skip, issuer message) then judged a
  // certificate the daemon never serves: measured `gaps: []` at boot against
  // ERR_TLS_CERT_ALTNAME_INVALID on every worker handshake.
  const x509 = bootParsedLeaf(opts.cert);
  if (!x509) {
    // Boot validation already rejected unparseable certs with a better message.
    return [];
  }
  const gaps: string[] = [];
  // Exactly what a worker gets: the serving file merged with the operator's
  // CA file (see resolveWorkerCaCertPath in channel-worker-supervisor.ts).
  //
  // The merge is all-or-nothing, and judges both files with the loader's own
  // rules — so an operator file Node cannot load contributes NOTHING to the
  // workers' trust and makes the merge hand them the daemon cert alone.
  // Judging it here with the looser `parseCertChain` (which also falls back to
  // DER, a format NODE_EXTRA_CA_CERTS never reads) is how a fused or DER
  // operator bundle got counted as an anchor at boot: the daemon log stayed
  // clean while every worker handshake failed UNABLE_TO_VERIFY_LEAF_SIGNATURE.
  const operatorChain = opts.operatorCaCert
    ? loadableCertificates(
        opts.operatorCaCert.toString('utf8'),
        opts.operatorCaCertSourcePath,
      )
    : undefined;
  // Same rule for the serving file — and when it fails, the merge does NOT
  // merge. `resolveWorkerCaCertPath` finds `daemonBlocks === undefined`,
  // discards the operator CA and hands workers the serving file alone, so
  // modelling a merged store here would report no gap while every worker
  // handshake fails. (A serving file that fails extraction can still serve:
  // `createSecureContext` accepts shapes the loader's framing rejects, so the
  // "it would have thrown at boot" premise this fallback used to carry was
  // false.)
  const servingBlocks = loadableCertificates(
    opts.cert.toString('utf8'),
    opts.certSourcePath,
  );
  // An unreadable serving file is a gap on its own terms: the workers receive
  // it as their whole bundle and their loader takes NOTHING from it, whether
  // or not an operator CA was set. Gating this on `operatorChain` reported
  // zero gaps on the no-operator path while every worker restart-looped —
  // the same hole that was closed, and tested, only for the with-operator case.
  const operatorDiscarded = !servingBlocks && operatorChain !== undefined;
  // The fallback keeps a leaf to reason about rather than reporting phantom
  // gaps, but it must not pretend the operator CA reached the workers — and it
  // must reason from the SAME leaf boot parsed, so the loose split only ever
  // supplies the rest of the chain.
  const servingChain =
    servingBlocks === undefined
      ? [
          x509,
          ...chain.filter(
            (member) => member.fingerprint256 !== x509.fingerprint256,
          ),
        ]
      : // The loader can read blocks out of the file and still not read the
        // block the daemon SERVES — a leaf exported by `openssl x509
        // -trustout` carries the `TRUSTED CERTIFICATE` label, which is not one
        // the loader takes a certificate from, so a `trusted leaf + plain root`
        // serving file yields `servingBlocks = [root]`. Starting the walk at
        // that root put it at depth 0, where the leaf-depth exemption below
        // waives the CA-capability check, and the walk returned anchored with
        // zero gaps: measured `gaps: []` at boot for a CA:FALSE root
        // (handshake INVALID_PURPOSE) and for a CA:TRUE root without
        // keyCertSign (handshake UNSPECIFIED), while `createSecureContext`
        // accepts the file and the daemon boots green and silent.
        //
        // So anchor the walk at the certificate boot parsed, the way the
        // `servingBlocks === undefined` fallback above already does; the
        // remaining blocks supply the rest of the chain.
        servingBlocks.some(
            (block) => block.fingerprint256 === x509.fingerprint256,
          )
        ? servingBlocks
        : [x509, ...servingBlocks];
  // Whether the leaf the walk starts from is one the workers' loader actually
  // gives them. It is not when the block the daemon serves is a block the
  // loader skips and the leaf had to be prepended above — a distinction that
  // only bites a SELF-SIGNED leaf, which anchors nothing it is absent from.
  const leafHeldByWorkers =
    servingBlocks !== undefined &&
    servingBlocks.some((block) => block.fingerprint256 === x509.fingerprint256);
  const workerTrustStore =
    operatorChain && servingBlocks
      ? [...operatorChain, ...servingChain]
      : servingChain;
  // A leaf in NODE_EXTRA_CA_CERTS is a usable trust anchor only when it signed
  // itself: chain verification has no PARTIAL_CHAIN flag here, so a CA-issued
  // leaf (what the `mkcert` flow this project documents produces) never
  // terminates the chain — unless something else in the worker's bundle
  // carries the issuer that does.
  // One clock for the whole report: the walk's issuer preference and the
  // per-member validity flags below must judge the same sampled instant, or
  // the walk can anchor through a certificate the report then contradicts.
  const now = Date.now();
  const anchorPath = walkWorkerAnchorPath(
    x509,
    workerTrustStore,
    now,
    // The `servingBlocks === undefined` fallback prepends the leaf too, but
    // that file already reports its own gap below and the workers receive it
    // verbatim; only the partial-read case needs the distinction.
    servingBlocks === undefined || leafHeldByWorkers,
  );
  // R7-2: this gap is pushed only after the anchor walk, because the read
  // error alone does not decide the outcome. `resolveWorkerCaCertPath`'s catch
  // hands the workers the SERVING file as their extra-CA store, and a
  // fullchain (certbot/mkcert's normal shape) anchors itself through it — the
  // walk above returns `anchored: true` for exactly that shape while this
  // message used to announce a certain UNABLE_TO_VERIFY_LEAF_SIGNATURE outage
  // that never happens.
  if (opts.operatorCaCertReadError !== undefined) {
    // The reassurance is only true when the fallback the workers get is
    // loadable: with `servingBlocks === undefined` the merge hands them the
    // serving file itself, their loader takes nothing from it, and
    // `anchored: true` above judged a certificate they never receive.
    const servingFallbackAnchors =
      anchorPath.anchored && servingBlocks !== undefined;
    gaps.push(
      `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" could not be read by ` +
        `the daemon (${opts.operatorCaCertReadError}), so channel workers ` +
        `receive no CA from it — a root-owned or mode-600 file is the usual ` +
        `cause, and its contents are not the problem. ` +
        (servingFallbackAnchors
          ? `--tls-cert "${opts.certPath}" carries an anchor of its own, and ` +
            `that file is what the workers fall back to, so their trust does ` +
            `not rest on this one today — whatever it was meant to add ` +
            `reaches nobody. Fix that file's permissions or path and restart.`
          : servingBlocks === undefined
            ? `--tls-cert "${opts.certPath}" itself holds no block the ` +
              `workers' loader can read, so their fallback bundle is that ` +
              `file alone and it anchors nothing — fixing this CA file's ` +
              `permissions changes nothing; re-export the serving file as ` +
              `the gap below describes and restart.`
            : `Every worker handshake to the daemon will fail ` +
              `UNABLE_TO_VERIFY_LEAF_SIGNATURE unless the issuing CA is ` +
              `already in the workers' default trust store. Fix that file's ` +
              `permissions or path and restart.`),
    );
  } else if (opts.operatorCaCert && !operatorChain) {
    gaps.push(
      `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" holds no PEM ` +
        `certificate block Node's loader can read — every ` +
        `-----BEGIN/END CERTIFICATE----- marker must sit alone on its own ` +
        `line and every block must decode, and a DER file is never read at ` +
        `all. Channel workers therefore receive the daemon cert alone and ` +
        `anchor nothing through this file. Re-export it as PEM and restart.`,
    );
  }
  if (!servingBlocks) {
    gaps.push(
      `--tls-cert "${opts.certPath}" holds no PEM certificate block Node's ` +
        `loader can read, so ` +
        (operatorDiscarded
          ? `the channel workers' bundle cannot be merged: they receive that ` +
            `file alone and NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" ` +
            `is discarded. `
          : `the channel workers receive a bundle their loader takes nothing ` +
            `from. `) +
        `Every worker handshake to the daemon will fail ` +
        `UNABLE_TO_VERIFY_LEAF_SIGNATURE. Re-export --tls-cert as PEM with ` +
        `every -----BEGIN/END CERTIFICATE----- marker alone on its own line ` +
        `and restart.`,
    );
  }
  const leafPurposeDefect = tlsServerPurposeDefect(x509);
  if (leafPurposeDefect) {
    gaps.push(
      `--tls-cert "${opts.certPath}" cannot be used as a TLS server ` +
        `certificate because ${leafPurposeDefect}. Every worker handshake ` +
        `to the daemon will fail INVALID_PURPOSE. Reissue the leaf with a ` +
        `TLS-server keyUsage and serverAuth extendedKeyUsage, then restart.`,
    );
  }
  if (anchorPath.nonCaTerminator) {
    // `cannotIssueCertificates` refuses a terminator for THREE independent
    // reasons, and naming only the basicConstraints one sent the operator of a
    // CA:TRUE root whose keyUsage omits keyCertSign round a reissue/restart
    // loop: it was told its root "carries basicConstraints CA:FALSE" (false),
    // that handshakes fail INVALID_PURPOSE (measured: "key usage does not
    // include certificate signing"), and to reissue with CA:TRUE — which it
    // already is. Same split the sibling `incapableIssuer` branch makes.
    const terminatorSubject = anchorPath.nonCaTerminator.subject.replace(
      /\r?\n/g,
      ', ',
    );
    gaps.push(
      issuerRefusedForKeyUsage(anchorPath.nonCaTerminator)
        ? `--tls-cert "${opts.certPath}" chains up to ` +
            `"${terminatorSubject}", which is self-signed but whose keyUsage ` +
            `does not include keyCertSign, so OpenSSL refuses to let it issue ` +
            `the certificates below it however its basicConstraints reads. ` +
            `Every worker handshake to the daemon will fail "key usage does ` +
            `not include certificate signing" even though the chain terminates ` +
            `on a self-signed certificate. Reissue that certificate with ` +
            `keyCertSign in its keyUsage and restart — CA:TRUE alone does not ` +
            `fix it, and no NODE_EXTRA_CA_CERTS can anchor a self-signed ` +
            `certificate through anything but itself.`
        : `--tls-cert "${opts.certPath}" chains up to ` +
            `"${terminatorSubject}", which is self-signed but is not a CA — it ` +
            `carries basicConstraints CA:FALSE or, as an X.509 v3 certificate, ` +
            `no basicConstraints at all, and OpenSSL refuses to let it issue ` +
            `the certificates below it, so every worker handshake to the ` +
            `daemon will fail INVALID_PURPOSE ("unsuitable certificate ` +
            `purpose"). Reissue that certificate with CA:TRUE, or point ` +
            `NODE_EXTRA_CA_CERTS at a real CA that anchors the chain, and ` +
            `restart.`,
    );
  } else if (anchorPath.incapableIssuer) {
    const keyUsageIsTheCause = issuerRefusedForKeyUsage(
      anchorPath.incapableIssuer,
    );
    gaps.push(
      `--tls-cert "${opts.certPath}" chains through ` +
        `"${anchorPath.incapableIssuer.subject.replace(/\r?\n/g, ', ')}", ` +
        (keyUsageIsTheCause
          ? `whose keyUsage does not include keyCertSign, so OpenSSL refuses ` +
            `to let it issue the certificate below it however its ` +
            `basicConstraints reads. Every worker handshake to the daemon ` +
            `will fail with an invalid-CA error even though the chain looks ` +
            `complete, and the issuing CA IS in their bundle. Reissue that ` +
            `intermediate with keyCertSign in its keyUsage and restart — ` +
            `pointing NODE_EXTRA_CA_CERTS elsewhere cannot fix it.`
          : `which is not a CA — it carries basicConstraints CA:FALSE or, as ` +
            `an X.509 v3 certificate, no basicConstraints at all, and ` +
            `OpenSSL refuses to let it issue the certificate below it. Every ` +
            `worker handshake to the daemon will fail INVALID_PURPOSE or ` +
            `INVALID_CA even though the chain looks complete. Reissue that ` +
            `intermediate with CA:TRUE, or point NODE_EXTRA_CA_CERTS at a ` +
            `chain whose intermediates are real CAs, and restart.`),
    );
  } else if (anchorPath.pathLengthViolation) {
    const { cert, constraint } = anchorPath.pathLengthViolation;
    gaps.push(
      `--tls-cert "${opts.certPath}" chains through ` +
        `"${cert.subject.replace(/\r?\n/g, ', ')}", whose basicConstraints ` +
        `carries pathlen:${constraint} — it permits at most ${constraint} ` +
        `intermediate CA${constraint === 1 ? '' : 's'} below it, and this ` +
        `chain has more. Every worker handshake to the daemon will fail ` +
        `PATH_LENGTH_EXCEEDED even though every certificate in the bundle ` +
        `verifies. Reissue that CA with a pathlen that covers the chain, or ` +
        `shorten the chain, and restart.`,
    );
  } else if (anchorPath.unheldSelfSignedLeaf) {
    gaps.push(
      `--tls-cert "${opts.certPath}" serves a self-signed certificate whose ` +
        `own PEM block is not one Node's NODE_EXTRA_CA_CERTS loader takes ` +
        `(a -----BEGIN TRUSTED CERTIFICATE----- block, as \`openssl x509 ` +
        `-trustout\` writes, is the usual cause), so the channel workers ` +
        `never receive that certificate — and a self-signed certificate ` +
        `verifies only when it is itself in the trust store. The daemon ` +
        `serves it fine, but every worker handshake will fail ` +
        `DEPTH_ZERO_SELF_SIGNED_CERT with nothing logged. Re-export ` +
        `--tls-cert with a plain -----BEGIN CERTIFICATE----- block and ` +
        `restart.`,
    );
  } else if (!anchorPath.anchored) {
    gaps.push(
      `--tls-cert "${opts.certPath}" is issued by another CA ` +
        `(${x509.issuer.replace(/\r?\n/g, ', ')}), not self-signed, and ` +
        `${
          !opts.operatorCaCertPath
            ? `no NODE_EXTRA_CA_CERTS is set`
            : opts.operatorCaCertReadError !== undefined
              ? `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" could not ` +
                `be read, so whatever it carries reached nobody`
              : operatorDiscarded
                ? `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" was ` +
                  `discarded together with the unloadable serving file ` +
                  `above, whatever it carries`
                : `NODE_EXTRA_CA_CERTS "${opts.operatorCaCertPath}" does not ` +
                  `carry a certificate that anchors it`
        }, so nothing in the channel workers' bundle anchors their trust — ` +
        `every worker handshake to the daemon will fail ` +
        `UNABLE_TO_VERIFY_LEAF_SIGNATURE unless the issuing CA is already in ` +
        `the workers' default trust store. ` +
        (operatorDiscarded
          ? `Re-export --tls-cert as described above and restart; ` +
            `NODE_EXTRA_CA_CERTS is not the file to change.`
          : opts.operatorCaCertReadError !== undefined
            ? `Make NODE_EXTRA_CA_CERTS readable by the daemon as described ` +
              `above and restart.`
            : `Point NODE_EXTRA_CA_CERTS at the issuing CA (for mkcert: ` +
              `"$(mkcert -CAROOT)/rootCA.pem") and restart.`),
    );
  }
  // `X509Certificate.verify` checks signatures only and never consults dates,
  // so an expired root or intermediate anchors "fine" here while every worker
  // handshake fails CERT_HAS_EXPIRED. Boot validation covers the leaf alone.
  for (const member of anchorPath.path) {
    if (member.fingerprint256 === x509.fingerprint256) continue;
    const subject = member.subject.replace(/\r?\n/g, ', ');
    // OpenSSL applies the server-purpose test to EVERY chain member, not
    // just the leaf (`check_purpose_ssl_server`), and `anyExtendedKeyUsage`
    // does not satisfy it in-chain — measured on Node v22.23.2: a CA:TRUE
    // keyCertSign intermediate carrying only clientAuth walks to anchored
    // here while every worker handshake fails INVALID_PURPOSE. `keyUsage`
    // is undefined when the certificate carries no extendedKeyUsage at all,
    // which OpenSSL accepts in a CA.
    if (member.keyUsage && !member.keyUsage.includes(TLS_SERVER_AUTH_OID)) {
      gaps.push(
        `--tls-cert "${opts.certPath}" chains through "${subject}", whose ` +
          `extendedKeyUsage does not include serverAuth — every worker ` +
          `handshake to the daemon will fail INVALID_PURPOSE. Reissue that ` +
          `chain member with serverAuth in its extendedKeyUsage and ` +
          `restart.`,
      );
      continue;
    }
    if (!certValidAt(member, now)) {
      if (new Date(member.validTo).getTime() < now) {
        gaps.push(
          `--tls-cert "${opts.certPath}" chains through "${subject}", which ` +
            `expired on ${member.validTo} — every worker handshake to the ` +
            `daemon will fail CERT_HAS_EXPIRED. Renew that chain member and ` +
            `restart.`,
        );
      } else {
        gaps.push(
          `--tls-cert "${opts.certPath}" chains through "${subject}", which is ` +
            `not yet valid (validFrom: ${member.validFrom}) — every worker ` +
            `handshake to the daemon will fail CERT_NOT_YET_VALID. Check that ` +
            `chain member's notBefore date or the system clock.`,
        );
      }
    }
  }
  const host = workerDialHost(opts.daemonUrl);
  if (host && !certCoversHost(x509, host)) {
    gaps.push(
      `--tls-cert "${opts.certPath}" has no subjectAltName covering ` +
        `"${host}", the host channel workers dial — every worker handshake ` +
        `will fail ERR_TLS_CERT_ALTNAME_INVALID. Reissue the certificate ` +
        `with that host in its SANs and restart.`,
    );
  }
  return gaps;
}

/**
 * Pull the `context.fileName` snapshot out of merged settings into a
 * typed string, falling back to `undefined` when the value is missing
 * or malformed.
 *
 * Validation contract:
 *   - non-empty string after trim → returned trimmed
 *   - array → first non-empty string element after trim, or undefined
 *   - anything else (object, number, boolean, undefined) → undefined
 *
 * Returning `undefined` leaves the workspace on the daemon's init-default
 * chain — the primary workspace's configured `context.fileName` snapshot
 * (`contextFilenameForInit`), then the hard-coded `QWEN.md` — so a malformed
 * value keeps the daemon alive rather than producing a garbage filename.
 */
export function extractContextFilename(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed !== '') return trimmed;
      }
    }
    return undefined;
  }
  return undefined;
}

function sessionArtifactsPersistenceAvailableFromSettings(
  settings: { general?: { chatRecording?: unknown } } | undefined,
): boolean {
  return settings?.general?.chatRecording !== false;
}

/**
 * Reads the optional sub-session concurrency and depth limits. Only
 * positive integers are honored; anything else falls back to the launcher's
 * built-in defaults. A present-but-invalid value is reported through
 * `onWarning` (matching the other settings-load fallback sites in this file)
 * so an operator who mistypes a cap sees the fallback instead of silently
 * running on the default. Caps are a daemon-resource control, so an untrusted
 * workspace's settings (skipped at load time) must not raise them — the
 * caller passes the already trust-filtered merged settings.
 */
export function subSessionConcurrencyCapsFromSettings(
  serve: {
    maxConcurrentSubSessionsPerCaller?: unknown;
    maxConcurrentSubSessionsTotal?: unknown;
    maxSubSessionDepth?: unknown;
  },
  onWarning: (message: string) => void = writeStderrLine,
): {
  maxConcurrentPerCaller?: number;
  maxConcurrentTotal?: number;
  maxSubSessionDepth?: number;
} {
  const asCap = (
    key: string,
    value: unknown,
    maximum = Infinity,
  ): number | undefined => {
    if (value === undefined) return undefined;
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= maximum
    ) {
      return value;
    }
    const range =
      maximum === Infinity
        ? 'a positive integer'
        : `an integer between 1 and ${maximum}`;
    onWarning(
      `qwen serve: ignoring invalid ${key} (${JSON.stringify(value)}); ` +
        `expected ${range}, falling back to the built-in default.`,
    );
    return undefined;
  };
  const maxSubSessionDepth = asCap(
    'maxSubSessionDepth',
    serve.maxSubSessionDepth,
    100,
  );
  const maxConcurrentPerCaller = asCap(
    'maxConcurrentSubSessionsPerCaller',
    serve.maxConcurrentSubSessionsPerCaller,
  );
  const maxConcurrentTotal = asCap(
    'maxConcurrentSubSessionsTotal',
    serve.maxConcurrentSubSessionsTotal,
  );
  return {
    ...(maxSubSessionDepth !== undefined ? { maxSubSessionDepth } : {}),
    ...(maxConcurrentPerCaller !== undefined ? { maxConcurrentPerCaller } : {}),
    ...(maxConcurrentTotal !== undefined ? { maxConcurrentTotal } : {}),
  };
}

/**
 * Reads the optional `serve.maxSessions` override. A non-negative integer or
 * `Infinity` is honored; anything else is reported and ignored so a mistyped
 * cap falls back to the built-in default instead of failing boot or silently
 * disabling backpressure. Workspace settings never reach here: the key is
 * workspace-restricted, and the serve fast path skips it structurally.
 */
export function maxSessionsFromSettings(
  serve: { maxSessions?: unknown } | undefined,
  onWarning: (message: string) => void = writeStderrLine,
): number | undefined {
  const value = serve?.maxSessions;
  if (value === undefined) return undefined;
  if (
    value === Number.POSITIVE_INFINITY ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  ) {
    return value;
  }
  onWarning(
    `qwen serve: ignoring invalid serve.maxSessions (${JSON.stringify(value)}); ` +
      `expected a non-negative integer (0 = unlimited), falling back to the built-in default.`,
  );
  return undefined;
}

/**
 * Per-workspace promise chain that serializes settings read-modify-write
 * cycles inside this process.
 *
 * Both `persistApprovalMode` and `persistDisabledTools` re-read
 * `tools.disabled` (or `tools.approvalMode`) from disk before writing
 * the merged result back, which is a textbook lost-update window if
 * two concurrent HTTP requests land at the same workspace. Threading
 * each call through this lock collapses the window.
 *
 * Scope is INTRA-process: per-workspace single-daemon is the supported
 * deployment shape. Errors propagate to the caller; the chain advances
 * to the next waiter regardless via the `.then(fn, fn)` pattern, so a
 * single failed write doesn't permanently stall persistence.
 */
const settingsWriteLocks = new Map<string, Promise<unknown>>();
function withSettingsLock<T>(
  workspace: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = settingsWriteLocks.get(workspace) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  settingsWriteLocks.set(workspace, next);
  return next;
}

/**
 * Per-workspace promise chain that keeps Skill toggle requests in arrival
 * order. A toggle resolves its catalog identity before taking the settings
 * lock; without this chain a later toggle could enqueue first and then be
 * overwritten by the earlier one. It is separate from `withSettingsLock` so
 * the identity read never blocks unrelated settings writes.
 */
const skillToggleChains = new Map<string, Promise<unknown>>();
function withSkillToggleOrder<T>(
  workspace: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = skillToggleChains.get(workspace) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  skillToggleChains.set(workspace, next);
  return next;
}

export interface RunHandle {
  server: Server;
  url: string;
  bridge: AcpSessionBridge;
  /**
   * Whether the Web Shell UI was actually mounted (assets resolved and
   * `serveWebShell !== false`). The `--open` launcher checks this so it never
   * points a browser at an API-only daemon.
   */
  webShellMounted: boolean;
  /**
   * The bearer token the daemon actually authenticates against (already
   * trimmed), or undefined when none is configured. `--open` reads this so the
   * URL it hands the browser always matches the server's value instead of
   * re-deriving it from argv/env.
   */
  resolvedToken?: string;
  /** Resolves when the full REST/Web/ACP runtime has been mounted. */
  runtimeReady: Promise<void>;
  /** Current primary runtime for callers that must inherit its trust lifetime. */
  getPrimaryWorkspaceRuntime(): WorkspaceRuntime | undefined;
  /** Live startup workspaces currently registered (primary first). */
  getStartupWorkspaces?(): readonly string[];
  /** Reserved Conversations root resolved for this daemon. */
  getConversationsRootPath?(): string;
  /**
   * The Local Control service, once the runtime app exists.
   *
   * A getter rather than a field because the runtime app is mounted after the
   * listener is up: at the moment this handle is constructed there is nothing
   * to hand back. Callers await `runtimeReady` first — before that it is
   * undefined, which is also what an API-only daemon returns forever.
   */
  getLocalControl(): LocalControlService | undefined;
  /** Resolves when the listener has fully closed and the bridge is drained. */
  close(options?: RunHandleCloseOptions): Promise<void>;
}

export interface RunHandleCloseOptions {
  /** Keep a `qwen daemon start --save-token` sidecar across an in-place update. */
  preserveDaemonToken?: boolean;
}

const retryableChannelWorkerShutdownErrors = new WeakSet<Error>();

function hasRetryableChannelWorkerShutdownError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.some(hasRetryableChannelWorkerShutdownError);
  }
  return (
    error instanceof Error && retryableChannelWorkerShutdownErrors.has(error)
  );
}

type CoreRuntime = typeof import('./core-runtime.js');
type LiveDiscoveryRuntime = typeof import('./live/discovery.js');
type SettingsRuntime = typeof import('@qwen-code/settings/config/settings.js');
type EnvironmentRuntime =
  typeof import('@qwen-code/settings/config/environment.js');
type LoadedSettingsAdapterRuntime =
  typeof import('./support/config/loadedSettingsAdapter.js');
type TrustedFoldersRuntime =
  typeof import('@qwen-code/settings/config/trustedFolders.js');
type ChannelServicePidfile = {
  readServiceInfo(): ServiceInfo | null;
  writeServeServiceInfo(opts: {
    channels: string[];
    servePid?: number;
    workerPid?: number;
    workers?: ServiceInfoWorker[];
  }): void;
  reserveServeServiceInfo(opts: {
    channels: string[];
    servePid?: number;
  }): void;
  removeServiceInfo(): void;
  removeServeServiceInfo?(servePid?: number): boolean;
};
type ChannelWorkerRuntime = {
  createChannelWorkerSupervisor(
    opts: CreateChannelWorkerSupervisorOptions,
  ): ChannelWorkerSupervisor;
  channelServicePidfile: ChannelServicePidfile;
  loadChannelsConfig: (typeof import('./support/commands/channel/runtime.js'))['loadChannelsConfig'];
  createChannelWorkerGroup: (typeof import('./channel-worker-group.js'))['createChannelWorkerGroup'];
  createChannelWorkerManager: (
    opts: CreateChannelWorkerManagerOptions,
  ) => ChannelWorkerManager;
  findCliEntryPath(): string;
  resolveWorkerCaCertPath(
    daemonCertPath: string,
    existing: string | undefined,
  ): string;
};

let channelWorkerRuntimePromise: Promise<ChannelWorkerRuntime> | undefined;
async function loadChannelWorkerRuntime(): Promise<ChannelWorkerRuntime> {
  channelWorkerRuntimePromise ??= Promise.all([
    import('./channel-worker-supervisor.js'),
    import('./support/commands/channel/pidfile.js'),
    import('./support/commands/channel/runtime.js'),
    import('./support/commands/channel/cli-entry-path.js'),
    import('./channel-worker-group.js'),
    import('./channel-worker-manager.js'),
  ])
    .then(
      ([
        supervisor,
        pidfile,
        channelRuntime,
        cliEntryPath,
        workerGroup,
        workerManager,
      ]) => ({
        createChannelWorkerSupervisor: supervisor.createChannelWorkerSupervisor,
        resolveWorkerCaCertPath: supervisor.resolveWorkerCaCertPath,
        channelServicePidfile: pidfile,
        loadChannelsConfig: channelRuntime.loadChannelsConfig,
        createChannelWorkerGroup: workerGroup.createChannelWorkerGroup,
        createChannelWorkerManager: workerManager.createChannelWorkerManager,
        findCliEntryPath: cliEntryPath.findCliEntryPath,
      }),
    )
    .catch((err: unknown) => {
      channelWorkerRuntimePromise = undefined;
      throw err;
    });
  return channelWorkerRuntimePromise;
}

export function createDisabledChannelWorkerSupervisor(): ChannelWorkerSupervisor {
  const snapshot = {
    enabled: false,
    state: 'disabled' as const,
    channels: [],
  };
  return {
    async start() {},
    async stop() {},
    async restart() {
      return { ...snapshot, channels: [] };
    },
    killAllSync() {},
    snapshot: () => ({ ...snapshot, channels: [] }),
    async enqueueWebhookTask() {
      throw new ChannelWebhookEnqueueError(
        'channel_worker_unavailable',
        'Channel worker is not running.',
      );
    },
  };
}

function writeServeChannelReservation(
  channelServicePidfile: ChannelServicePidfile,
  channels: string[],
): void {
  channelServicePidfile.reserveServeServiceInfo({
    channels,
    servePid: process.pid,
  });
}

function channelServicePidfileConflictError(info: ServiceInfo): Error {
  const owner = info.owner === 'serve' ? 'qwen serve' : 'qwen channel start';
  return Object.assign(
    new Error(
      `Channel service is already running under ${owner} (PID ${info.pid}). Stop it before enabling daemon-managed channels.`,
    ),
    { code: 'channel_service_conflict', owner: info.owner, pid: info.pid },
  );
}

function channelServiceStartingConflictError(): Error {
  return Object.assign(
    new Error(
      'Channel service is already starting. Retry after the current startup finishes.',
    ),
    // `starting` distinguishes the transient exclusive-create race (no holder
    // record was ever read) from a real holder conflict, so the boot decline
    // gate does not latch on it — the runtime lease re-check handles the race.
    { code: 'channel_service_conflict', starting: true },
  );
}

export interface RunQwenServeDeps {
  /** The application launcher owns signals when it supervises other services. */
  installSignalHandlers?: boolean;
  managedLocalWeb?: ManagedLocalWebOptions;
  /**
   * Environment keys that must never reach daemon children. The managed-local
   * launcher uses this to exclude database credentials reintroduced by loaded
   * or reloaded env files.
   */
  excludeChildEnvKey?: (name: string) => boolean;
  /** Serialized managed-local database env exclusions propagated to ACP children. */
  managedLocalEnvExclusions?: string;
  /** Only CLI entrypoints opt into replacing their own daemon process. */
  updateRestartArgv?: readonly string[];
  /** Custom update restarter (used by multi-process launchers like `runManagedLocalServe`). */
  restartForUpdate?: (launcher: string) => Promise<void>;
  /** Optional manual-only update instructions override (e.g. colocated bundles). */
  daemonUpdateManualOnlyInstructions?: (
    latestVersion: string,
  ) => readonly string[];
  /** Original process start time inherited across an in-place `execve` update. */
  processStartedAt?: string;
  /** Bridge instance; tests inject a fake. Defaults to a fresh real one. */
  bridge?: AcpSessionBridge;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot;
  /** Test/embed override for the plain HTTP server constructor. */
  httpServerFactory?: (app: Application) => Server;
  /** Test override for resolving `localhost` before authority is derived. */
  bindHostnameLookup?: (
    hostname: string,
  ) => Promise<{ address: string; family: number }>;
  /**
   * Whether to start the real ACP child eagerly after listen. The ordinary
   * CLI keeps this on; the Managed application starts Local ACP on demand.
   * Tests can disable it to avoid waiting on a real child bridge.
   */
  preheatBridge?: boolean;
  /**
   * Workspace filesystem factory. When omitted, `runQwenServe`
   * constructs one using `boundWorkspace`, `trustedWorkspace`, and a
   * default warning-emit hook. Tests inject a real factory + custom
   * emit to capture audit events.
   */
  fsFactory?: WorkspaceFileSystemFactory;
  /**
   * Trust snapshot for the bound workspace at boot. Drives the
   * `WorkspaceFileSystem`'s `assertTrustedForIntent` gate — read
   * intents always pass; mutating intents (`write`, `edit`) throw
   * `untrusted_workspace` when this is false. Defaults to true:
   * the daemon binds at boot to a workspace the operator
   * explicitly chose, and the trust dialog flow that ungates write
   * permissions in the interactive CLI is not used by the daemon.
   * When omitted, the daemon evaluates the current trust policy and
   * hot-reloads runtime generations as that policy changes. Tests can pin
   * this value to disable hot reload and assert a fixed trust state.
   */
  trustedWorkspace?: boolean;
  /**
   * Audit-emit hook for `fs.access` / `fs.denied`. Defaults to a
   * stderr warning every 100 events so a regression that drops
   * audit emission stays visible in the operator log.
   */
  fsAuditEmit?: (event: BridgeEvent) => void;
  /**
   * Startup backoff in ms before the first background worktree retention sweep.
   * Production defaults to 30000 (30 s); tests/embedders may pass `0` or a
   * shorter delay to trigger immediately.
   */
  worktreeRetentionInitialDelayMs?: number;
  /**
   * Lightweight settings summary already loaded by the serve fast path.
   * Reusing it avoids a second pre-listen settings/env scan.
   */
  bootSettings?: ServeFastPathSettings;
  /**
   * Pre-resolved daemon debug directory. The full CLI/exported API can pass
   * Storage.getGlobalDebugDir(); the serve fast path intentionally avoids
   * importing core before listen and instead derives this from bootSettings.
   */
  daemonLogBaseDir?: string;
  /**
   * Internal CLI fast-path mode: resolve once the TCP listener is ready.
   * The default preserves the embedded API contract by resolving only after
   * the runtime bridge and routes are mounted.
   */
  resolveOnListen?: boolean;
  /**
   * Internal serve fast-path mode: keep bootstrap /health responsive before
   * starting the heavier runtime graph. A fallback timer still starts runtime
   * when no health probe arrives. Only applies with resolveOnListen.
   *
   * This also moves the failure surface: the discovery record exists before
   * the runtime is built, so a runtime startup failure after this point exits
   * non-zero instead of leaving a listener that never serves. A launcher that
   * waits on the child (`qwen daemon start`) relies on that to fail loud
   * rather than reporting a daemon that is gone.
   */
  deferRuntimeUntilFirstHealth?: boolean;
  /**
   * Bounds background runtime mounting after the listener is ready. Defaults to
   * QWEN_SERVE_RUNTIME_STARTUP_TIMEOUT_MS, then 120s. Use 0 to disable.
   */
  runtimeStartupTimeoutMs?: number;
  channelWorkerSupervisorFactory?: (
    opts: CreateChannelWorkerSupervisorOptions,
  ) => ChannelWorkerSupervisor;
  workerTlsTrustVerifier?: typeof verifyWorkerTlsTrust;
  /**
   * Test/embed override for the boot-time certification that the channel
   * worker daemon URL is local to this host. Production refuses a bind the
   * host cannot answer through `assertChannelWorkerDaemonUrlIsLocal`; tests
   * inject a recorder to pin that boot runs the certification before
   * starting workers.
   */
  channelWorkerUrlCertifier?: typeof assertChannelWorkerDaemonUrlIsLocal;
  channelServicePidfile?: ChannelServicePidfile;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  /** Test/embed override; production uses the private user Conversations root. */
  liveConversationWorkspace?: ConversationWorkspace;
  /** Test/embed override; production uses ~/.qwen for the Live Host locator. */
  liveDiscoveryStableBaseDir?: string;
  /** Test/embed override for stable Live locator ownership handoff. */
  liveDiscoveryRetryDelayMs?: number;
  /** Test/embed override; production uses process.platform. */
  runtimePlatform?: NodeJS.Platform;
  probeExecutionSandbox?: ServeExecutionSandboxProbe;
}

function shouldPreheatBridge(deps: RunQwenServeDeps): boolean {
  if (deps.preheatBridge !== undefined) return deps.preheatBridge;
  return process.env['VITEST_WORKER_ID'] === undefined;
}

let coreRuntimePromise: Promise<CoreRuntime> | undefined;
function loadCoreRuntime(): Promise<CoreRuntime> {
  coreRuntimePromise ??= import('./core-runtime.js');
  return coreRuntimePromise;
}

let liveDiscoveryRuntimePromise: Promise<LiveDiscoveryRuntime> | undefined;
function loadLiveDiscoveryRuntime(): Promise<LiveDiscoveryRuntime> {
  liveDiscoveryRuntimePromise ??= import('./live/discovery.js');
  return liveDiscoveryRuntimePromise;
}

let settingsRuntimePromise:
  | Promise<{
      settings: SettingsRuntime;
      environment: EnvironmentRuntime;
      loadedSettingsAdapter: LoadedSettingsAdapterRuntime;
      trustedFolders: TrustedFoldersRuntime;
    }>
  | undefined;
function loadSettingsRuntimeModules(): Promise<{
  settings: SettingsRuntime;
  environment: EnvironmentRuntime;
  loadedSettingsAdapter: LoadedSettingsAdapterRuntime;
  trustedFolders: TrustedFoldersRuntime;
}> {
  settingsRuntimePromise ??= Promise.all([
    import('@qwen-code/settings/config/settings.js'),
    import('@qwen-code/settings/config/environment.js'),
    import('./support/config/loadedSettingsAdapter.js'),
    import('@qwen-code/settings/config/trustedFolders.js'),
  ]).then(([settings, environment, loadedSettingsAdapter, trustedFolders]) => ({
    settings,
    environment,
    loadedSettingsAdapter,
    trustedFolders,
  }));
  return settingsRuntimePromise;
}

async function loadServeRuntimeModules(options?: { hostedHarness?: boolean }) {
  const [
    serverModule,
    bridgeModule,
    sharedSessionReaperModule,
    worktreeRetentionModule,
    spawnChannelModule,
    processRegistryModule,
    workspaceModule,
    workspaceTypesModule,
    daemonStatusProviderModule,
    workspaceProvidersStatusModule,
    lazyRouteModule,
    totalSessionAdmissionModule,
    loadAdmissionModule,
    workspaceRegistryModule,
    workspaceRuntimeCoordinatorModule,
    promptLedgerModule,
    sessionExecutionEngineSelectorModule,
    managedExecutionEngineModule,
    acpStandbyControllerModule,
    hostedHarnessMountModule,
    daemonHousekeepingModule,
    transcriptReaderModule,
  ] = await Promise.all([
    import('./server.js'),
    import('@qwen-code/acp-bridge/bridge'),
    import('@qwen-code/acp-bridge/sharedSessionReaper'),
    import('./server/worktree-retention.js'),
    import('@qwen-code/acp-bridge/spawnChannel'),
    import('@qwen-code/acp-bridge/processRegistry'),
    import('./workspace-service/index.js'),
    import('./workspace-service/types.js'),
    import('./daemon-status-provider.js'),
    import('./workspace-providers-status.js'),
    import('./server/lazy-route.js'),
    import('./total-session-admission.js'),
    import('./load-admission.js'),
    import('./workspace-registry.js'),
    import('./workspace-runtime-coordinator.js'),
    import('./prompt-terminal-ledger.js'),
    import('./session-execution-engine-selector.js'),
    import('./managed-execution-engine.js'),
    import('./acp-standby-controller.js'),
    options?.hostedHarness
      ? import('./hosted-harness-mount.js')
      : Promise.resolve(undefined),
    import('./daemon-housekeeping.js'),
    import('@qwen-code/qwen-code-core/services/session-transcript-reader.js'),
  ]);
  return {
    createServeApp: serverModule.createServeApp,
    getActiveSseCount: serverModule.getActiveSseCount,
    resolveBoundWorkspacesFromIdeEnv:
      serverModule.resolveBoundWorkspacesFromIdeEnv,
    resolveBridgeFsFactory: serverModule.resolveBridgeFsFactory,
    createAcpSessionBridge: bridgeModule.createAcpSessionBridge,
    createSharedSessionReaper:
      sharedSessionReaperModule.createSharedSessionReaper,
    DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS:
      worktreeRetentionModule.DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS,
    createSpawnChannelFactory: spawnChannelModule.createSpawnChannelFactory,
    daemonAcpNdJsonLimits: spawnChannelModule.DAEMON_ACP_NDJSON_LIMITS,
    ProcessRegistry: processRegistryModule.ProcessRegistry,
    createDaemonWorkspaceService: workspaceModule.createDaemonWorkspaceService,
    WorkspaceSettingsPartialPersistError:
      workspaceTypesModule.WorkspaceSettingsPartialPersistError,
    createDaemonStatusProvider:
      daemonStatusProviderModule.createDaemonStatusProvider,
    createWorkspaceProvidersStatusProvider:
      workspaceProvidersStatusModule.createWorkspaceProvidersStatusProvider,
    createWorkspaceSkillsStatusProvider:
      lazyRouteModule.createLazyWorkspaceSkillsStatusProvider,
    mountHostedHarnessSubsystem:
      hostedHarnessMountModule?.mountHostedHarnessSubsystem,
    createTotalSessionAdmissionController:
      totalSessionAdmissionModule.createTotalSessionAdmissionController,
    createLoadAdmissionMonitor: loadAdmissionModule.createLoadAdmissionMonitor,
    DISABLED_LOAD_ADMISSION_SNAPSHOT:
      loadAdmissionModule.DISABLED_LOAD_ADMISSION_SNAPSHOT,
    createWorkspaceRegistry: workspaceRegistryModule.createWorkspaceRegistry,
    createWorkspaceSessionOwnerIndex:
      workspaceRegistryModule.createWorkspaceSessionOwnerIndex,
    createWorkspaceGenerationGuard:
      workspaceRegistryModule.createWorkspaceGenerationGuard,
    getWorkspaceRuntimeCoordinatorIfSupported:
      workspaceRuntimeCoordinatorModule.getWorkspaceRuntimeCoordinatorIfSupported,
    createPromptLedgerSink: promptLedgerModule.createPromptLedgerSink,
    bindBridgePromptLedger: promptLedgerModule.bindBridgePromptLedger,
    createPairedExecutionEngines:
      sessionExecutionEngineSelectorModule.createPairedExecutionEngines,
    createManagedExecutionEngine:
      managedExecutionEngineModule.createManagedExecutionEngine,
    createServeAcpStandbyPool:
      acpStandbyControllerModule.createServeAcpStandbyPool,
    attachHousekeeping: daemonHousekeepingModule.attachServeDaemonHousekeeping,
    configureSessionTranscriptIndexCacheLimits:
      transcriptReaderModule.configureSessionTranscriptIndexCacheLimits,
    flushPersistedTranscriptIndexWrites:
      transcriptReaderModule.flushPersistedTranscriptIndexWrites,
  };
}

/**
 * Warms lazy serve runtime chunks while an external dependency (such as the
 * Managed local Java control plane) boots in parallel.
 */
export function prewarmServeRuntimeModules(): void {
  void loadServeRuntimeModules().catch(() => undefined);
  void loadSettingsRuntimeModules().catch(() => undefined);
  void loadCoreRuntime().catch(() => undefined);
}

function advertisedMaxSessions(value: number | undefined): number | null {
  if (value === undefined) return DEFAULT_MAX_SESSIONS;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

function advertisedMaxPendingPromptsPerSession(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

function channelIdleTimeoutMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_TIMEOUT_MS)
    : 0;
}

function sessionIdleTimeoutMs(value: number | undefined): number {
  return value !== undefined
    ? channelIdleTimeoutMs(value)
    : DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

function sessionPromptSettledCloseGraceMs(value: number | undefined): number {
  return value !== undefined
    ? channelIdleTimeoutMs(value)
    : DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS;
}

function resolvedServeMaxSessionsPerChild(
  opts: Pick<ServeOptions, 'maxSessionsPerChild' | 'experimentalPairedEngines'>,
): number | undefined {
  if (opts.experimentalPairedEngines) return undefined;
  if (opts.maxSessionsPerChild === undefined) {
    return DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD;
  }
  const resolved = resolveMaxSessionsPerChild(opts.maxSessionsPerChild);
  return resolved === Infinity ? undefined : resolved;
}

export function currentServeFeaturesForRunQwenServe(
  opts: ServeOptions,
  sessionShellCommandEnabled: boolean,
  sessionArtifactsPersistenceAvailable: boolean,
  workspaceRuntimeAvailable: boolean,
  currentSessionSchedulingAvailable: boolean,
  workspaceGenerationOptionsAvailable: boolean,
  env: Readonly<Record<string, string | undefined>>,
  hostCapabilities: HostCapabilities,
  gitWorkspaceCloneAvailable: boolean,
  executionSandboxEnabled = false,
): string[] {
  return getAdvertisedServeFeatures(undefined, {
    executionSandboxEnabled,
    hostedHarness: opts.profile === 'hosted-harness',
    requireAuth: opts.requireAuth === true,
    mcpPoolActive: opts.mcpPoolActive !== false,
    externalToolGuardActive: opts.externalToolGuard?.mode === 'required',
    allowOriginActive:
      opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
    ...(opts.promptDeadlineMs !== undefined
      ? { promptDeadlineMs: opts.promptDeadlineMs }
      : {}),
    ...(opts.writerIdleTimeoutMs !== undefined
      ? { writerIdleTimeoutMs: opts.writerIdleTimeoutMs }
      : {}),
    persistSettingAvailable: true,
    modelPreferencesAvailable:
      opts.profile !== 'hosted-harness' && !opts.experimentalPairedEngines,
    userSkillActivationAvailable: true,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    sessionGenerationAvailable: true,
    sessionBtwStreamAvailable: true,
    currentSessionSchedulingAvailable,
    workspaceGenerationAvailable: true,
    workspaceGenerationOptionsAvailable,
    rateLimit: opts.rateLimit === true,
    reloadAvailable: true,
    channelReloadAvailable: opts.channelSelection !== undefined,
    channelControlAvailable: true,
    channelManagementAvailable: true,
    persistentWorkspaceRegistrationAvailable: true,
    workspaceRuntimeRemovalAvailable: true,
    workspaceDirectoriesAvailable: opts.experimentalPairedEngines !== true,
    // Advertise the same host-conditional and WS feature flags as the runtime
    // path (serve-features.ts) so the bootstrap `/capabilities` window doesn't
    // briefly under-report them.
    ...hostCapabilities,
    localFileOpenAvailable:
      hostCapabilities.localPathOpenAvailable && isLoopbackBind(opts.hostname),
    workspaceRuntimeAvailable,
    // The production wiring below always registers these, so the bootstrap
    // envelope must not under-report them either — the runtime envelope
    // serves all five once the app is up.
    dynamicWorkspaceRegistrationAvailable: true,
    scratchWorkspaceRegistrationAvailable: true,
    gitWorkspaceCloneAvailable,
    standaloneSessionsAvailable: true,
    sessionPrRefreshAvailable:
      opts.profile !== 'hosted-harness' && isSessionPrRefreshEnabledByEnv(env),
    workspaceTrustHotReloadAvailable: true,
    acpHttpEnabled:
      opts.profile !== 'hosted-harness' &&
      resolveAcpHttpEnabled(env as NodeJS.ProcessEnv),
    clientMcpOverWsEnabled: opts.clientMcpOverWs === true,
    cdpTunnelOverWsEnabled: opts.cdpTunnelOverWs === true,
    browserAutomationMcpAvailable: isBrowserAutomationMcpAvailable(opts, env),
  });
}

function createBootstrapCapabilities(input: {
  opts: ServeOptions;
  boundWorkspace: string;
  primaryWorkspaceTrusted?: boolean;
  qwenCodeVersion?: string;
  sessionShellCommandEnabled: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  workspaceRuntimeAvailable: boolean;
  currentSessionSchedulingAvailable: boolean;
  workspaceGenerationOptionsAvailable: boolean;
  permissionPolicy: PermissionPolicy | undefined;
  env: Readonly<Record<string, string | undefined>>;
  hostCapabilities: HostCapabilities;
  gitWorkspaceCloneAvailable: boolean;
  shell: CapabilitiesEnvelope['shell'];
  executionSandboxEnabled?: boolean;
}): CapabilitiesEnvelope {
  const serveFeatures = currentServeFeaturesForRunQwenServe(
    input.opts,
    input.sessionShellCommandEnabled,
    input.sessionArtifactsPersistenceAvailable,
    input.workspaceRuntimeAvailable,
    input.currentSessionSchedulingAvailable,
    input.workspaceGenerationOptionsAvailable,
    input.env,
    input.hostCapabilities,
    input.gitWorkspaceCloneAvailable,
    input.executionSandboxEnabled === true,
  );
  const standbyOnly = input.opts.standbyOnly === true;
  return {
    v: CAPABILITIES_SCHEMA_VERSION,
    sessionCloseRequireIdle: true,
    protocolVersions: getServeProtocolVersions(),
    ...(input.qwenCodeVersion
      ? { qwenCodeVersion: input.qwenCodeVersion }
      : {}),
    shell: input.shell,
    mode: input.opts.mode,
    features: standbyOnly
      ? formatStandbyCapabilitiesFeatures(
          serveFeatures,
          PR1_STANDBY_CAPABILITY_FLAGS,
        )
      : serveFeatures,
    modelServices: [],
    workspaceCwd: input.boundWorkspace,
    ...(standbyOnly
      ? {
          workspaces: [
            {
              id: workspaceRegistrationId(input.boundWorkspace),
              cwd: input.boundWorkspace,
              primary: true,
              trusted: input.primaryWorkspaceTrusted === true,
            },
          ],
        }
      : {}),
    transports: ['rest'],
    policy: { permission: input.permissionPolicy ?? 'first-responder' },
    limits: {
      maxRegisteredWorkspaces: input.opts.maxRegisteredWorkspaces,
      maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
      ...(input.opts.maxTotalSessions !== undefined
        ? {
            maxSessionsPerWorkspace: advertisedMaxSessions(
              input.opts.maxSessions,
            ),
            maxTotalSessions: positiveFiniteOrNull(input.opts.maxTotalSessions),
          }
        : {}),
      maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
        input.opts.maxPendingPromptsPerSession,
      ),
      sessionRestoreTimeoutMs: resolveSessionRestoreTimeoutMs(input.opts),
    },
  };
}

function validateRateLimitOptions(opts: ServeOptions): void {
  if (opts.rateLimit !== true) return;
  for (const [name, value] of [
    ['rateLimitPrompt', opts.rateLimitPrompt],
    ['rateLimitMutation', opts.rateLimitMutation],
    ['rateLimitRead', opts.rateLimitRead],
  ] as const) {
    if (
      value !== undefined &&
      (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0)
    ) {
      throw new TypeError(
        `Invalid ${name}: ${value}. Must be a positive integer.`,
      );
    }
  }
  if (
    opts.rateLimitWindowMs !== undefined &&
    (!Number.isFinite(opts.rateLimitWindowMs) ||
      !Number.isInteger(opts.rateLimitWindowMs) ||
      opts.rateLimitWindowMs < 1000)
  ) {
    throw new TypeError(
      `Invalid rateLimitWindowMs: ${opts.rateLimitWindowMs}. Must be an integer >= 1000.`,
    );
  }
}

export function createLazyBridgeProxy(
  getBridge: () => AcpSessionBridge | undefined,
  getStartupError: () => string | undefined = () => undefined,
): AcpSessionBridge {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const bridge = getBridge();
        if (!bridge) {
          const startupError = getStartupError();
          if (startupError) {
            throw new Error(
              `Daemon bridge runtime is not available: ${startupError}`,
            );
          }
          throw new Error('Daemon bridge runtime is still starting.');
        }
        const value = Reflect.get(bridge, prop, bridge) as unknown;
        return typeof value === 'function' ? value.bind(bridge) : value;
      },
    },
  ) as AcpSessionBridge;
}

export function resolveRuntimeStartupTimeoutMs(
  override: number | undefined,
): number {
  if (override !== undefined) {
    return Number.isFinite(override) && override > 0 ? override : 0;
  }
  const raw = process.env[RUNTIME_STARTUP_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS;
  }
  const trimmed = raw.trim();
  if (trimmed === '0') return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_RUNTIME_STARTUP_TIMEOUT_MS;
}

export async function waitForRuntimeStartingForShutdown(
  runtimeStarting: Promise<void> | undefined,
  daemonLog: Pick<DaemonLogger, 'warn'>,
  timeoutMs = SHUTDOWN_FORCE_CLOSE_MS,
): Promise<void> {
  if (!runtimeStarting) return;

  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    runtimeStarting,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        daemonLog.warn(
          `${timeoutMs}ms runtime-startup wait reached during shutdown; continuing listener close`,
        );
        resolve();
      }, timeoutMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const BOOTSTRAP_HEALTH_PATH = '/health';
const BOOTSTRAP_CAPABILITIES_PATH = '/capabilities';
const BOOTSTRAP_DAEMON_STATUS_PATH = '/daemon/status';
const BOOTSTRAP_SERVE_PATHS = new Set([
  BOOTSTRAP_HEALTH_PATH,
  BOOTSTRAP_CAPABILITIES_PATH,
  BOOTSTRAP_DAEMON_STATUS_PATH,
]);

const RUNTIME_STARTUP_FAILED_ENVELOPE = {
  error: 'Daemon runtime failed to start',
  code: 'daemon_runtime_failed',
} as const;
const RUNTIME_STARTUP_STARTING_ENVELOPE = {
  error: 'Daemon runtime is still starting',
  code: 'daemon_runtime_starting',
} as const;

function runtimeStartupEnvelope(runtimeError: string | undefined) {
  return runtimeError
    ? RUNTIME_STARTUP_FAILED_ENVELOPE
    : RUNTIME_STARTUP_STARTING_ENVELOPE;
}

export function createBootstrapServeApp(input: {
  opts: ServeOptions;
  getPort: () => number;
  boundWorkspace: string;
  startup: DaemonStartupSnapshot;
  daemonLog: DaemonLogger;
  qwenCodeVersion?: string;
  sessionShellCommandEnabled: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  workspaceRuntimeAvailable: boolean;
  currentSessionSchedulingAvailable: boolean;
  getWorkspaceGenerationOptionsAvailable: () => Promise<boolean>;
  getPrimaryWorkspaceTrusted?: () => Promise<boolean>;
  permissionPolicy: PermissionPolicy | undefined;
  multiWorkspaceCapabilitiesRequireRuntime: boolean;
  getRuntimeError: () => string | undefined;
  getChannelWorkerSnapshot: () => ReturnType<
    ChannelWorkerSupervisor['snapshot']
  >;
  getChannelWorkerSnapshots: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures: () => readonly ChannelRestoreFailure[];
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot;
  hostCapabilities: HostCapabilities;
  onHealthServed?: () => void;
  remoteOAuth?: RemoteOAuthRuntime;
  primaryOriginBoot?: PrimaryOriginBootState;
  executionSandboxEnabled?: boolean;
}): Application {
  const {
    opts,
    getPort,
    boundWorkspace,
    startup,
    daemonLog,
    qwenCodeVersion,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    workspaceRuntimeAvailable,
    currentSessionSchedulingAvailable,
    getWorkspaceGenerationOptionsAvailable,
    getPrimaryWorkspaceTrusted,
    permissionPolicy,
    multiWorkspaceCapabilitiesRequireRuntime,
    getRuntimeError,
    getChannelWorkerSnapshot,
    getChannelWorkerSnapshots,
    getChannelRestoreFailures,
    getDiskSpaceSnapshot,
    getHostMemorySnapshot,
    getHostResourceLimitsSnapshot,
    hostCapabilities,
    onHealthServed,
    remoteOAuth,
    primaryOriginBoot,
    executionSandboxEnabled,
  } = input;
  const app = express();
  const authSource = remoteOAuth?.createCredentials(opts.token) ?? opts.token;

  installSelfOriginStripMiddleware(app, getPort, opts.hostname);
  // Same admission order as the runtime app (createServeApp): Host gate, then
  // the remote same-origin check, then the CORS wall — so a request gets the
  // same reject body in every boot phase.
  app.use(hostAllowlist(opts.hostname, getPort));
  installRemoteSelfOriginMiddleware(app, opts.hostname, authSource);
  const bootstrapOrigins = [
    ...(opts.allowOrigins ?? []),
    ...(primaryOriginBoot?.bootstrapOrigins ?? []),
  ];
  app.use(
    bootstrapOrigins.length > 0 || primaryOriginBoot?.onBootstrapRejected
      ? allowOriginCors(
          parseAllowOriginPatterns(bootstrapOrigins),
          primaryOriginBoot?.onBootstrapRejected
            ? { onPrimaryRejectedOrigin: primaryOriginBoot.onBootstrapRejected }
            : undefined,
        )
      : denyBrowserOriginCors,
  );
  if (opts.profile === 'hosted-harness') {
    app.use((req, res, next) => {
      if (req.path === '/health' || req.path === '/capabilities') next();
      else res.sendStatus(404);
    });
  }

  const healthHandler = (req: Request, res: Response): void => {
    const runtimeError = getRuntimeError();
    if (runtimeError !== undefined) {
      res.status(503).json({
        status: 'degraded',
        error: runtimeError,
      });
      return;
    }

    if (onHealthServed) {
      res.once('finish', onHealthServed);
    }
    if (isDeepHealthQuery(req.query['deep'])) {
      res.setHeader('Retry-After', '1');
      res.status(503).json({ status: 'degraded', reason: 'bootstrap' });
      return;
    }
    res.status(200).json({ status: 'ok' });
  };
  const loopback = isLoopbackBind(opts.hostname);
  const exposeHealthPreAuth = loopback && !opts.requireAuth && !remoteOAuth;
  if (exposeHealthPreAuth) app.get(BOOTSTRAP_HEALTH_PATH, healthHandler);
  if (remoteOAuth) {
    const preAuthRateLimiter = opts.rateLimit
      ? installRateLimiter(app, opts, daemonLog, { mount: false })
      : undefined;
    if (preAuthRateLimiter) setRateLimiter(app, preAuthRateLimiter);
    remoteOAuth.registerPreAuthRoutes(app, {
      daemonLog,
      ...(preAuthRateLimiter ? { rateLimiter: preAuthRateLimiter } : {}),
    });
  }
  app.use(bearerAuth(authSource));

  if (!exposeHealthPreAuth) {
    app.get(BOOTSTRAP_HEALTH_PATH, healthHandler);
  }

  app.get(BOOTSTRAP_CAPABILITIES_PATH, async (_req: Request, res: Response) => {
    if (opts.profile === 'hosted-harness') {
      res.setHeader('Retry-After', '1');
      res.status(503).json({ error: 'Hosted Harness is starting.' });
      return;
    }
    if (multiWorkspaceCapabilitiesRequireRuntime) {
      const runtimeError = getRuntimeError();
      if (runtimeError === undefined) {
        res.setHeader('Retry-After', '1');
      }
      res.status(503).json(runtimeStartupEnvelope(runtimeError));
      return;
    }
    const [
      workspaceGenerationOptionsAvailable,
      primaryWorkspaceTrusted,
      gitWorkspaceCloneAvailable,
      { getShellConfiguration },
    ] = await Promise.all([
      getWorkspaceGenerationOptionsAvailable(),
      getPrimaryWorkspaceTrusted
        ? getPrimaryWorkspaceTrusted()
        : Promise.resolve(false),
      getGitAvailability(),
      import('@qwen-code/qwen-code-core/utils/shell-utils.js'),
    ]);
    res.status(200).json(
      createBootstrapCapabilities({
        opts,
        boundWorkspace,
        primaryWorkspaceTrusted,
        qwenCodeVersion,
        sessionShellCommandEnabled,
        sessionArtifactsPersistenceAvailable,
        workspaceRuntimeAvailable,
        currentSessionSchedulingAvailable,
        workspaceGenerationOptionsAvailable,
        permissionPolicy,
        env: process.env,
        hostCapabilities,
        gitWorkspaceCloneAvailable,
        shell: getShellConfiguration().shell,
        executionSandboxEnabled,
      }),
    );
  });

  app.get(BOOTSTRAP_DAEMON_STATUS_PATH, async (req: Request, res: Response) => {
    const detail = parseDaemonStatusQuery(req.query);
    if (!detail.ok) {
      res.status(400).json({ error: detail.error, code: detail.code });
      return;
    }
    if (detail.workspace !== undefined) {
      // No workspace registry exists before the runtime app mounts. Fail
      // closed rather than answering with the primary workspace's details.
      res.setHeader('Retry-After', '1');
      res.status(503).json({
        error:
          'Workspace diagnostics are unavailable while the runtime starts.',
        code: 'workspace_runtime_unavailable',
      });
      return;
    }
    const runtimeError = getRuntimeError();
    const runtimeFailed = runtimeError !== undefined;
    const issue: DaemonStatusIssue = runtimeError
      ? {
          code: 'daemon_runtime_failed',
          severity: 'error',
          message: runtimeError,
        }
      : {
          code: 'daemon_runtime_starting',
          severity: 'warning',
          message: 'Daemon runtime is still starting.',
        };
    const daemonLogStatus = daemonLog.getStatus();
    const issues: DaemonStatusIssue[] = [issue];
    // Boot restore records are written before the runtime app exists, and
    // this route never waits for it, so this is the only response that can
    // carry them during the cold window.
    pushChannelRestoreIssues(issues, getChannelRestoreFailures());
    if (remoteOAuth) {
      issues.push(...remoteOAuth.alertMonitor.toDaemonIssues());
    }
    if (daemonLogStatus.health === 'degraded') {
      issues.push({
        code: 'daemon_log_degraded',
        severity: 'warning',
        message:
          'Daemon file logging is degraded; inspect full status for details.',
      });
    }
    const { inspectSessionScannerHealth } = await import(
      '@qwen-code/qwen-code-core/services/session-scanner.js'
    );
    const nativeScannerStatus = summarizeNativeScannerHealth(
      inspectSessionScannerHealth(),
    );
    if (nativeScannerStatus?.issue) {
      issues.push(nativeScannerStatus.issue);
    }
    const disk = applyDiskSpaceToIssues(issues, getDiskSpaceSnapshot);
    const hostMemory = applyHostMemoryToIssues(issues, getHostMemorySnapshot);
    const hostResources = applyHostResourceLimitsToIssues(
      issues,
      getHostResourceLimitsSnapshot,
    );
    if (detail.detail === 'health') {
      res.status(200).json(
        buildBootstrapDaemonStatusHealthResponse({
          status:
            runtimeFailed || issues.some((e) => e.severity === 'error')
              ? 'error'
              : 'warning',
          issues,
          qwenCodeVersion,
          runId: daemonLogStatus.runId,
          runtimeError,
          hostMemory,
          diskSpace: disk,
          hostResources,
        }),
      );
      return;
    }
    const [workspaceGenerationOptionsAvailable, gitWorkspaceCloneAvailable] =
      await Promise.all([
        getWorkspaceGenerationOptionsAvailable(),
        getGitAvailability(),
      ]);
    // Same gate the runtime applies (see runQwenServeImpl): pinned journal
    // flags or a budget with no usable pool disable growth, so the
    // bootstrap response matches what the runtime will wire.
    const bootstrapJournalGrowthPoolMb =
      opts.daemonMemoryBudget !== undefined
        ? serveJournalGrowthPoolMb({
            budget: opts.daemonMemoryBudget,
            maxJournalEvents: opts.maxJournalEvents,
            maxJournalBytes: opts.maxJournalBytes,
          })
        : 0;
    const channelWorker = getChannelWorkerSnapshot();
    const channelWorkers = getChannelWorkerSnapshots();
    const response: DaemonStatusResponse = {
      v: 1,
      detail: detail.detail,
      generatedAt: new Date().toISOString(),
      status:
        runtimeFailed || issues.some((e) => e.severity === 'error')
          ? 'error'
          : 'warning',
      issues,
      daemon: {
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
        mode: opts.mode,
        workspaceCwd: boundWorkspace,
        startup: {
          ...startup,
          preheat: { ...startup.preheat },
        },
        ...(qwenCodeVersion ? { qwenCodeVersion } : {}),
        ...(daemonLog.getDaemonId()
          ? { daemonId: daemonLog.getDaemonId() }
          : {}),
        runId: daemonLogStatus.runId,
        logMode: daemonLogStatus.mode,
        logHealth: daemonLogStatus.health,
        ...(detail.detail === 'full' && daemonLog.getLogPath()
          ? { logPath: daemonLog.getLogPath() }
          : {}),
        ...(detail.detail === 'full'
          ? {
              logIssues: daemonLogStatus.issues,
              logDroppedRecords: daemonLogStatus.droppedRecords,
              logDroppedBytes: daemonLogStatus.droppedBytes,
            }
          : {}),
      },
      security: {
        tokenConfigured: Boolean(opts.token),
        requireAuth: opts.requireAuth === true,
        loopbackBind: loopback,
        allowOriginConfigured:
          opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
        allowOriginMode: allowOriginMode(opts.allowOrigins),
        sessionShellCommandEnabled,
        ...(remoteOAuth ? { oauthEnabled: true } : {}),
      },
      limits: {
        maxRegisteredWorkspaces: opts.maxRegisteredWorkspaces!,
        maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
        maxSessions: advertisedMaxSessions(opts.maxSessions),
        maxTotalSessions: positiveFiniteOrNull(opts.maxTotalSessions),
        maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
          opts.maxPendingPromptsPerSession,
        ),
        listenerMaxConnections: listenerMaxConnections(opts.maxConnections),
        maxSseConnections: sseMaxConnections(
          opts.maxConnections,
          opts.maxSseConnections,
        ),
        maxSseConnectionsPerListener: sseListenerCapsForStatus(
          opts.maxConnections,
          opts.maxSseConnections,
        ),
        eventRingSize: opts.eventRingSize ?? DEFAULT_RING_SIZE,
        eventRingMaxBytes: opts.eventRingMaxBytes!,
        compactedReplayMaxBytes:
          opts.compactedReplayMaxBytes ?? DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
        maxJournalEvents: opts.maxJournalEvents ?? DEFAULT_MAX_JOURNAL_EVENTS,
        maxJournalBytes: opts.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES,
        promptDeadlineMs: positiveFiniteOrNull(opts.promptDeadlineMs),
        writerIdleTimeoutMs: positiveFiniteOrNull(
          resolveWriterIdleBudgetMs(opts.writerIdleTimeoutMs),
        ),
        channelIdleTimeoutMs: channelIdleTimeoutMs(opts.channelIdleTimeoutMs),
        sessionIdleTimeoutMs: sessionIdleTimeoutMs(opts.sessionIdleTimeoutMs),
        sessionPromptSettledCloseGraceMs: sessionPromptSettledCloseGraceMs(
          opts.sessionPromptSettledCloseGraceMs,
        ),
        maxSessionsPerChild: resolvedServeMaxSessionsPerChild(opts) ?? null,
        acpConnectionCap: null,
        acpPreAttachMaxFramesPerStream: null,
        acpPreAttachMaxFramesPerConnection: null,
        acpPreAttachMaxFramesGlobal: null,
        acpPreAttachMaxPayloadBytesPerConnection: null,
        acpPreAttachMaxPayloadBytesGlobal: null,
        // No child-heap policy during bootstrap: it is built with the
        // runtime, so `enforced` is correctly false and `childHeap` null in
        // this window even when the flag says `enforce`.
        memory: toDaemonStatusMemoryLimits(
          opts.daemonMemoryBudget,
          undefined,
          bootstrapJournalGrowthPoolMb > 0
            ? {
                poolBytes: bootstrapJournalGrowthPoolMb * 1024 * 1024,
                hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
                baselineMaxEvents:
                  opts.maxJournalEvents ?? DEFAULT_MAX_JOURNAL_EVENTS,
                baselineMaxBytes:
                  opts.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES,
              }
            : null,
        ),
      },
      capabilities: {
        protocolVersions: getServeProtocolVersions(),
        features: currentServeFeaturesForRunQwenServe(
          opts,
          sessionShellCommandEnabled,
          sessionArtifactsPersistenceAvailable,
          workspaceRuntimeAvailable,
          currentSessionSchedulingAvailable,
          workspaceGenerationOptionsAvailable,
          process.env,
          hostCapabilities,
          gitWorkspaceCloneAvailable,
        ),
      },
      runtime: {
        loading: runtimeError === undefined,
        ...(runtimeError ? { error: runtimeError } : {}),
        ...(hostMemory ? { hostMemory } : {}),
        ...(disk ? { diskSpace: disk } : {}),
        ...(hostResources ? { hostResources } : {}),
        ...(nativeScannerStatus
          ? { nativeScanner: nativeScannerStatus.nativeScanner }
          : {}),
        sessions: { active: 0 },
        permissions: {
          pending: 0,
          policy: permissionPolicy ?? 'first-responder',
        },
        channel: { live: false },
        channelWorker,
        ...(channelWorkers.length > 0 ? { channelWorkers } : {}),
        transport: {
          restSseActive: 0,
          streamOccupancy: getSseOccupancy(),
          acp: {
            enabled: false,
            connections: 0,
            connectionStreams: 0,
            sessionStreams: 0,
            sseStreams: 0,
            wsStreams: 0,
            pendingClientRequests: 0,
            preAttach: {
              bufferedConnectionFrames: 0,
              bufferedSessionFrames: 0,
              pendingDeliveryFrames: 0,
              usedFrames: 0,
              usedBytes: 0,
              highWaterFrames: 0,
              highWaterBytes: 0,
              guardFailures: 0,
            },
          },
        },
        rateLimit: {
          enabled: opts.rateLimit === true,
          rejectedSinceStart: {
            prompt: 0,
            mutation: 0,
            read: 0,
          },
        },
        activity: {
          activePrompts: 0,
          pendingPrompts: 0,
          queuedPrompts: 0,
          lastActivityAt: null,
          idleSinceMs: null,
        },
        process: process.memoryUsage(),
      },
      ...(detail.detail === 'full'
        ? {
            full: {
              sessions: [],
              acpMounts: [],
              acpConnections: [],
              workspace: {},
              auth: {
                supportedDeviceFlowProviders: [],
                pendingDeviceFlowCount: 0,
              },
            },
          }
        : {}),
    };

    res.status(200).json(response);
  });

  app.use((_req: Request, res: Response): void => {
    res.status(503).json(runtimeStartupEnvelope(getRuntimeError()));
  });

  return app;
}

function createDelegatingServeApp(
  bootstrapApp: Application,
  getRuntimeApp: () => Application | undefined,
  options: {
    waitForDeferredRuntimeRoutes?: boolean;
    startRuntime?: () => boolean;
    runtimeReady?: Promise<void>;
    authenticateDeferredRuntimeRequest?: RequestHandler;
    authenticateDeferredChannelWebhookRequest?: DeferredChannelWebhookAuthenticator;
    isPreAuthRequest?: (req: Request) => boolean | Promise<boolean>;
  } = {},
): Application {
  const app = express();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const dispatch = async (): Promise<void> => {
      let target = getRuntimeApp();
      if (
        !target &&
        options.waitForDeferredRuntimeRoutes === true &&
        !isBootstrapServeRoute(req) &&
        !isCorsPreflightRequest(req) &&
        options.startRuntime &&
        options.runtimeReady
      ) {
        const waitStartedAt = performance.now();
        const timing: DeferredRuntimeRequestTiming = {
          startedAt: new Date(),
          path: 'joined',
        };
        const webhookAuth = isChannelWebhookRequest(req)
          ? options.authenticateDeferredChannelWebhookRequest
          : undefined;
        const authGate = webhookAuth
          ? undefined
          : options.authenticateDeferredRuntimeRequest;
        const preAuthExempted =
          (webhookAuth !== undefined || authGate !== undefined) &&
          (await Promise.resolve(options.isPreAuthRequest?.(req)).catch(
            () => false,
          )) === true;
        let webhookPassed = false;
        if (!preAuthExempted) {
          if (webhookAuth) {
            webhookPassed = await webhookAuth(req, res);
            if (!webhookPassed) return;
          }
          if (authGate && !runSynchronousRequestGate(authGate, req, res, next))
            return;
        }
        setDeferredRuntimeRequestTiming(req, timing);
        if (options.startRuntime()) {
          timing.path = 'started_on_request';
        }
        try {
          await options.runtimeReady;
        } catch {
          if (preAuthExempted || webhookPassed) {
            // The bootstrap app serves the failure envelope only behind its
            // bearer gate, which neither a pre-auth navigation nor a
            // secret-authenticated webhook can pass — answer here so the
            // caller sees the startup failure, not a 401.
            res.status(503).json(RUNTIME_STARTUP_FAILED_ENVELOPE);
            return;
          }
          // Fall through to the bootstrap app so it can report the startup error.
        } finally {
          timing.waitMs =
            Math.round((performance.now() - waitStartedAt) * 100) / 100;
        }
        target = getRuntimeApp();
      }
      const handler = (target ?? bootstrapApp) as unknown as (
        req: Request,
        res: Response,
        next: NextFunction,
      ) => void;
      handler(req, res, next);
    };
    void dispatch().catch(next);
  });
  return app;
}

function isBootstrapServeRoute(req: Request): boolean {
  const path =
    req.path.length > 1 && req.path.endsWith('/')
      ? req.path.slice(0, -1)
      : req.path;
  return BOOTSTRAP_SERVE_PATHS.has(path);
}

function isCorsPreflightRequest(req: Request): boolean {
  return (
    req.method === 'OPTIONS' &&
    Boolean(req.headers.origin) &&
    Boolean(
      req.headers['access-control-request-method'] ||
        req.headers['access-control-request-headers'],
    )
  );
}

function runSynchronousRequestGate(
  handler: RequestHandler,
  req: Request,
  res: Response,
  next: NextFunction,
): boolean {
  let passed = false;
  handler(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    passed = true;
  });
  return passed;
}

/**
 * Validate options + start the listener. Resolves once the server is ready
 * to accept connections.
 *
 * Token resolution order:
 *   1. explicit `opts.token`
 *   2. `QWEN_SERVER_TOKEN` env var
 *   3. a generated ephemeral bearer when neither source is present and the
 *      bind is non-loopback (printed once at startup; loopback binds never
 *      generate and keep the trusted tokenless mode)
 *
 * Boot refuses to start when a supplied token source is explicitly empty;
 * that is a hard rule, not a warning, per the threat model in the design
 * issue. A non-loopback bind with no source at all generates instead of
 * refusing.
 */
interface DaemonLoggerLifecycleCallbacks {
  initialized(logger: DaemonLogger): void;
  published(): void;
  signalOwned(): void;
  // Called once the startup scrub has mutated the host process.env, with
  // the restore close() would run. runQwenServe's catch invokes it when
  // startup fails after the scrub — the close() path is unreachable then,
  // and an embedded caller must not keep a permanently scrubbed env.
  scrubApplied(restoreScrubbedLoaderEnv: () => void): void;
  // Called with the loader-key rejection reporter this run installed, so the
  // startup-failure catch can clear it only when it is still the active one —
  // a co-resident daemon that installed after us must keep its own reporter.
  reporterInstalled(reporter: LoaderKeyRejectionReporter): void;
}

/**
 * Validates and canonicalizes a `--workspace` boot argument. Extracted to
 * module scope (from the runQwenServe closure) so the #7139 sandbox path
 * translation ahead of the absolute-path guard is testable — this is the
 * primary reproduction path of that issue.
 */
export function validateAndCanonicalizeWorkspaceInput(
  rawWorkspace: string,
): string {
  // #7139: inside a Linux container sandbox a Windows host forwards
  // `--workspace C:\…` in host shape; translate to the bind-mount
  // location BEFORE the absolute-path guard, which would otherwise
  // reject it (`path.isAbsolute('C:\…')` is false on POSIX).
  const workspace = translateAndCheckAbsoluteWorkspacePath(rawWorkspace);
  if (workspace === null) {
    throw new Error(
      `Invalid --workspace "${rawWorkspace}": must be an absolute path.`,
    );
  }
  try {
    const stats = fs.statSync(workspace);
    if (!stats.isDirectory()) {
      throw new WorkspaceDirectoryUnavailableError(
        `Invalid --workspace "${workspace}": exists but is not a directory.`,
      );
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'ENOENT') {
        throw new WorkspaceDirectoryUnavailableError(
          `Invalid --workspace "${workspace}": directory does not exist.`,
        );
      }
      // EACCES / EPERM: the path exists but the current user can't
      // stat it (typical for SIP-protected paths on macOS, root-owned
      // dirs the daemon's user can't traverse, etc.). The raw Node
      // SystemError has the path AND the syscall but no operator-
      // facing breadcrumb that this came from `--workspace`. Wrap
      // both codes so the boot failure points at the flag the
      // operator actually set.
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(
          `Invalid --workspace "${workspace}": permission denied ` +
            `(${String(code)}). The path exists but cannot be stat'd ` +
            `by the current user.`,
        );
      }
    }
    throw err;
  }
  return canonicalizeWorkspace(workspace);
}

export async function runQwenServe(
  optsIn: RunQwenServeOptions,
  deps: RunQwenServeDeps = {},
): Promise<RunHandle> {
  let daemonLog: DaemonLogger | undefined;
  let owner: 'startup' | 'handle' | 'signal' = 'startup';
  let restoreScrubbedLoaderEnv: (() => void) | undefined;
  let installedLoaderRejectionReporter: LoaderKeyRejectionReporter | undefined;
  try {
    return await runQwenServeImpl(optsIn, deps, {
      initialized: (logger) => {
        daemonLog = logger;
      },
      published: () => {
        if (owner === 'startup') owner = 'handle';
      },
      signalOwned: () => {
        if (owner === 'startup') owner = 'signal';
      },
      scrubApplied: (restore) => {
        restoreScrubbedLoaderEnv = restore;
      },
      reporterInstalled: (reporter) => {
        installedLoaderRejectionReporter = reporter;
      },
    });
  } catch (error) {
    // Startup failed after the scrub and (when the logger was up) the
    // reporter install; the close() path that reverts both is unreachable.
    // Clear only our own reporter so a co-resident daemon keeps its own.
    if (installedLoaderRejectionReporter) {
      clearLoaderKeyRejectionReporterIfCurrent(
        installedLoaderRejectionReporter,
      );
    }
    if (daemonLog && owner === 'startup') {
      const startupLog = daemonLog;
      writeDaemonLifecycleBestEffort(() =>
        startupLog.error(
          'daemon startup failed',
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
      await startupLog.close();
    }
    restoreScrubbedLoaderEnv?.();
    throw error;
  }
}

async function loadOptionalWorkspaceWorktreeRoot(
  workspaceCwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted: boolean,
): Promise<string> {
  const { resolveWorkspaceWorktreeRootSetting } = await import(
    './server/worktree-root.js'
  );
  return resolveWorkspaceWorktreeRootSetting(workspaceCwd, {
    environment,
    workspaceTrusted,
  });
}

let brokenPipeGuardInstalled = false;

/**
 * stdout/stderr may be pipes whose reader leaves (`qwen serve | head -n 1`,
 * a log shipper closing its end). Node reports EPIPE as an asynchronous
 * 'error' event that no try/catch around write() can see; without a listener
 * it becomes an uncaught exception and kills the already-listening daemon
 * together with its sessions and channel workers. The daemon's job is
 * serving; a vanished log reader is not a reason to stop it. Non-EPIPE
 * stream errors are re-thrown so real faults still surface.
 */
function installServeBrokenPipeGuard(): void {
  if (brokenPipeGuardInstalled) return;
  brokenPipeGuardInstalled = true;
  const ignoreEpipe = (err: NodeJS.ErrnoException): void => {
    if (err.code !== 'EPIPE') throw err;
  };
  process.stdout.on('error', ignoreEpipe);
  process.stderr.on('error', ignoreEpipe);
}

// Refcount of co-resident hosted-harness daemons in this process; the shared
// process.env marker is restored to the ambient value only at last release.
let managedMarkerDepth = 0;
let managedMarkerAmbient: string | undefined;

async function runQwenServeImpl(
  optsIn: RunQwenServeOptions,
  deps: RunQwenServeDeps,
  loggerLifecycle: DaemonLoggerLifecycleCallbacks,
): Promise<RunHandle> {
  installServeBrokenPipeGuard();
  const runStartedAt = performance.now();
  // Embedded callers pass the credential through `optsIn`. Remove any ambient
  // copy before freezing runtime environments or starting auxiliary workers.
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  const consumedProcessStartedAt = consumeExecveProcessStartedAt();
  const inheritedProcessStartedAt =
    deps.processStartedAt ?? consumedProcessStartedAt;
  const channelDeliveryAuthorizations = new ChannelDeliveryAuthorizationStore();
  let shouldPreheat =
    optsIn.profile !== 'hosted-harness' &&
    !deps.bridge &&
    shouldPreheatBridge(deps);
  const startup: DaemonStartupSnapshot = {
    processStartedAt: new Date(
      Date.now() - Math.round(process.uptime() * 1000),
    ).toISOString(),
    preheat: {
      status: deps.bridge
        ? 'external_bridge'
        : shouldPreheat && optsIn.standbyOnly !== true
          ? 'scheduled'
          : 'not_scheduled',
    },
  };
  // Validate before freezing the value into the immutable daemon base env so a
  // bad scope can never be baked into a runtime, even transiently.
  if (
    optsIn.memoryProjectScope !== undefined &&
    !(MEMORY_PROJECT_SCOPES as readonly string[]).includes(
      optsIn.memoryProjectScope,
    )
  ) {
    throw new TypeError(
      `Invalid memoryProjectScope: ${String(optsIn.memoryProjectScope)}. ` +
        'Must be "git-root" or "workspace".',
    );
  }
  const eventRingMaxBytes = normalizeMaxRingBytes(optsIn.eventRingMaxBytes);
  preResolveServeFastPathHomeEnvOverrides();
  const bootOperatorSandboxSettings = readOperatorSandboxSettings();
  const sandbox = createServeExecutionSandboxController(
    optsIn,
    bootOperatorSandboxSettings,
    deps,
  );

  const hostedHarnessPullMode = isHostedHarnessPullMode(optsIn);
  const { token, generated: generatedToken } = resolveRemoteServeToken(
    optsIn.token,
    hostedHarnessPullMode || isLoopbackBind(optsIn.hostname),
  );
  const hostedHarnessCapabilityDigest =
    optsIn.hostedHarnessCapabilityDigest ??
    (optsIn.profile === 'hosted-harness'
      ? process.env[HOSTED_HARNESS_CAPABILITY_DIGEST_ENV]
      : undefined);
  validateHostedHarnessProfile({
    ...optsIn,
    token,
    requireAuth:
      optsIn.profile === 'hosted-harness' ? true : optsIn.requireAuth,
    hostedHarnessCapabilityDigest,
  });
  // The Hosted Harness is the Managed Agent's session host. Stamp the
  // attribution marker before the base env freeze so the in-process Hosted
  // turns (loadCliConfig's ACP fallback reads process.env) and every spawned
  // child inherit it. The stamp is refcounted: co-resident embedded daemons
  // share process.env, so the ambient value is restored only when the last
  // hosted harness closes. Other profiles never touch the shared slot; they
  // drop an inherited marker from their own base env copy only, so an
  // independent daemon's children do not inherit a co-resident harness's (or
  // the launcher's) marker while the harness keeps its attribution (same
  // rule as `qwen daemon start`'s START_ENV_DROP, applied per daemon).
  // Registered with the lifecycle immediately so a startup failure before
  // the loader scrub still restores an embedded caller's env. scrubApplied
  // is a single-slot setter, so the later combined registration replaces
  // this one for the startup-failure catch; the shutdown handler calls this
  // restore explicitly next to the loader restore, so a successful close
  // releases the refcount exactly once.
  const previousManagedRuntimeMarker =
    process.env[QWEN_CODE_MANAGED_RUNTIME_ENV];
  if (optsIn.profile === 'hosted-harness') {
    if (managedMarkerDepth === 0) {
      managedMarkerAmbient = previousManagedRuntimeMarker;
    }
    managedMarkerDepth += 1;
    process.env[QWEN_CODE_MANAGED_RUNTIME_ENV] = '1';
  }
  // One-shot per boot: the shutdown block and the startup-failure catch are
  // independent callers (a runtimeReady rejection closes the handle and then
  // rejects into the catch), so a second call must not decrement again.
  let managedMarkerReleased = false;
  const restoreManagedRuntimeMarker = (): void => {
    if (optsIn.profile !== 'hosted-harness') return;
    if (managedMarkerReleased) return;
    managedMarkerReleased = true;
    managedMarkerDepth -= 1;
    if (managedMarkerDepth > 0) return;
    if (managedMarkerAmbient === undefined) {
      delete process.env[QWEN_CODE_MANAGED_RUNTIME_ENV];
    } else {
      process.env[QWEN_CODE_MANAGED_RUNTIME_ENV] = managedMarkerAmbient;
    }
  };
  loggerLifecycle.scrubApplied(restoreManagedRuntimeMarker);
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (optsIn.profile !== 'hosted-harness') {
    delete baseEnv[QWEN_CODE_MANAGED_RUNTIME_ENV];
  }
  const liveConversationWorkspace =
    deps.liveConversationWorkspace ??
    new ConversationWorkspace({
      rootPath:
        optsIn.conversationsDir !== undefined
          ? optsIn.conversationsDir
          : readEnvironmentVariable(baseEnv, 'QWEN_CONVERSATIONS_DIR'),
    });
  // The dev harness (scripts/dev.js) stamps DEV=true into the same env that
  // carries the tsx loader's NODE_OPTIONS, so only then does the base env
  // keep loader vars — dev-mode ACP children and channel workers need the
  // loader to boot their .ts entries. DEV is hardcoded-excluded from
  // project .env/settings.env (shared-env-keys.ts), so this consults the
  // launch environment only. Every other launch scrubs them here, before
  // the freeze: the base env is what session-hosting children (the ACP
  // child, channel daemon workers) spawn with, and a loader var that
  // reaches them runs during Node bootstrap — before the child's own
  // post-boot scrub could ever remove it.
  if (process.env['DEV'] !== 'true') {
    scrubInheritedLoaderEnv(baseEnv);
  }
  const excludeChildEnvKey = deps.excludeChildEnvKey;
  scrubExcludedChildEnvKeys(baseEnv, excludeChildEnvKey);
  if (deps.managedLocalEnvExclusions) {
    baseEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV] = deps.managedLocalEnvExclusions;
  } else {
    delete baseEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV];
  }
  const daemonRuntimeBaseEnv: Readonly<NodeJS.ProcessEnv> =
    Object.freeze(baseEnv);
  const { buildExcludedRuntimeEnvironment, reloadExcludedEnvironment } =
    createRuntimeEnvironmentExclusions(
      daemonRuntimeBaseEnv,
      process.env,
      excludeChildEnvKey,
    );
  // The daemon process itself is done with loader vars either way:
  // session-shell subprocesses run here with process.env while their cwd is
  // another workspace. The scrub is reference-counted (see
  // acquireInheritedLoaderEnvScrub) so overlapping embedded daemons in one
  // process do not restore each other's loader vars mid-flight, and reverted
  // on close() so an embedded caller reusing the host process gets its launch
  // environment back.
  const loaderEnvScrub = acquireInheritedLoaderEnvScrub(
    process.env,
    'qwen serve',
    'daemon',
  );
  const scrubbedLoaderEnvKeys = loaderEnvScrub.removedKeys;
  const restoreScrubbedLoaderEnv = (): void => {
    loaderEnvScrub.release();
  };
  loggerLifecycle.scrubApplied(() => {
    restoreScrubbedLoaderEnv();
    restoreManagedRuntimeMarker();
  });

  // An empty --hostname (an unset variable in an alias or compose file) makes
  // Node bind every interface; treat it as operator error rather than an
  // intentional wildcard, so a config mistake can never silently produce a
  // remote-listening daemon. Pull-mode Hosted Harness never binds a socket.
  if (!hostedHarnessPullMode && !optsIn.hostname.trim()) {
    throw new Error(
      'Invalid --hostname: empty value binds every interface. Pass an ' +
        'explicit address (e.g. --hostname 0.0.0.0) or omit the flag.',
    );
  }

  const bindHostname = hostedHarnessPullMode
    ? '127.0.0.1'
    : optsIn.hostname.toLowerCase() === 'localhost'
      ? (await (deps.bindHostnameLookup ?? lookup)(optsIn.hostname)).address
      : optsIn.hostname;
  if (
    !hostedHarnessPullMode &&
    optsIn.profile === 'hosted-harness' &&
    !isLoopbackAddress(bindHostname)
  ) {
    throw new Error(
      '--profile hosted-harness resolved outside the loopback interface.',
    );
  }
  // Generation keys on the operator's spelling (with the literal `localhost`
  // resolved once). The fail-closed backstop for a spelling that resolves
  // off-loopback is the resolved-address refusal further below — it must not
  // be folded into this operand, which by construction never sees it.
  const trustedLoopbackMode = isTrustedLoopbackMode({
    loopbackBind: isLoopbackAddress(bindHostname),
    tokenConfigured: token !== undefined,
    requireAuth: optsIn.requireAuth === true,
  });
  const channelDeliveryDiagnosticRedaction: WorkerDiagnosticRedactionOptions = {
    workerEnv: daemonRuntimeBaseEnv,
    ...(token ? { daemonToken: token } : {}),
  };
  let sessionShellCommandEnabled =
    optsIn.enableSessionShell === true &&
    (token !== undefined || trustedLoopbackMode);
  if (
    optsIn.enableSessionShell === true &&
    token === undefined &&
    !trustedLoopbackMode
  ) {
    writeStderrLine(
      `qwen serve: --enable-session-shell ignored because no bearer token ` +
        `is configured. Set ${QWEN_SERVER_TOKEN_ENV} or pass --token to ` +
        `enable direct session shell.`,
    );
  }
  // Env-var fallback for the deadline options. Explicit option
  // beats the env beats unset (= unlimited). `parseDeadlineEnv` throws
  // on malformed values so an `export QWEN_SERVE_PROMPT_DEADLINE_MS=abc`
  // typo fails boot loudly instead of silently disabling the cap.
  const promptDeadlineMs =
    optsIn.promptDeadlineMs ??
    parseDeadlineEnv(
      QWEN_SERVE_PROMPT_DEADLINE_MS_ENV,
      process.env[QWEN_SERVE_PROMPT_DEADLINE_MS_ENV],
    );
  const writerIdleTimeoutMs =
    optsIn.writerIdleTimeoutMs ??
    parseDeadlineEnv(
      QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV,
      process.env[QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV],
    );
  const clientMcpOverWsEnv = process.env[QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV];
  const cdpTunnelOverWsEnv = process.env[QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV];
  const chromeExtensionOriginAllowed = hasChromeExtensionOrigin(
    optsIn.allowOrigins,
  );
  const rawWorkspaces = resolveWorkspaceInputs(optsIn.workspace);
  const rawWorkspace = rawWorkspaces[0]!;
  // daemonMemoryBudget is assigned after construction, once the budget is
  // resolved below.
  const opts: ServeOptions = {
    ...optsIn,
    ...(hostedHarnessPullMode ? { port: 0 } : {}),
    eventRingMaxBytes,
    hostname: bindHostname,
    requireAuth:
      optsIn.profile === 'hosted-harness' ? true : optsIn.requireAuth,
    maxRegisteredWorkspaces: resolveMaxRegisteredWorkspaces(
      optsIn.maxRegisteredWorkspaces,
      daemonRuntimeBaseEnv,
    ),
    token,
    hostedHarnessCapabilityDigest,
    promptDeadlineMs,
    writerIdleTimeoutMs,
    workspace: rawWorkspace,
    clientMcpOverWs:
      optsIn.profile === 'hosted-harness'
        ? false
        : (optsIn.clientMcpOverWs ??
          (!envFlagDisabled(clientMcpOverWsEnv) &&
            clientMcpOverWsEnv !== undefined)),
    cdpTunnelOverWs:
      optsIn.profile === 'hosted-harness'
        ? false
        : (optsIn.cdpTunnelOverWs ??
          (!envFlagDisabled(cdpTunnelOverWsEnv) &&
            (cdpTunnelOverWsEnv !== undefined ||
              chromeExtensionOriginAllowed))),
  };
  let channelRuntime = opts.channelSelection
    ? await loadChannelWorkerRuntime()
    : undefined;
  let channelServicePidfile =
    deps.channelServicePidfile ?? channelRuntime?.channelServicePidfile;
  const ensureChannelRuntime = async (): Promise<ChannelWorkerRuntime> => {
    channelRuntime ??= await loadChannelWorkerRuntime();
    channelServicePidfile ??= channelRuntime.channelServicePidfile;
    return channelRuntime;
  };
  let channelPidfileReserved = false;
  const removeCurrentServePidfile = (): void => {
    if (!channelServicePidfile) return;
    if (!channelPidfileReserved) return;
    if (channelServicePidfile.removeServeServiceInfo) {
      if (channelServicePidfile.removeServeServiceInfo(process.pid)) {
        channelPidfileReserved = false;
      } else {
        const info = channelServicePidfile.readServiceInfo();
        if (
          !info ||
          info.owner !== 'serve' ||
          info.pid !== process.pid ||
          info.servePid !== process.pid
        ) {
          channelPidfileReserved = false;
        }
      }
      return;
    }
    const info = channelServicePidfile.readServiceInfo();
    if (
      info?.owner === 'serve' &&
      info.pid === process.pid &&
      info.servePid === process.pid
    ) {
      channelServicePidfile.removeServiceInfo();
      const remaining = channelServicePidfile.readServiceInfo();
      channelPidfileReserved =
        remaining?.owner === 'serve' &&
        remaining.pid === process.pid &&
        remaining.servePid === process.pid;
    } else {
      channelPidfileReserved = false;
    }
  };
  const reserveChannelServicePidfile = (
    selection: ServeChannelSelection,
  ): void => {
    if (!channelServicePidfile) {
      throw new Error('Channel service pidfile runtime is not available.');
    }
    const channelPidfileNames = channelSelectionNames(selection);
    const existingChannelService = channelServicePidfile.readServiceInfo();
    if (existingChannelService) {
      throw channelServicePidfileConflictError(existingChannelService);
    }
    try {
      writeServeChannelReservation(channelServicePidfile, channelPidfileNames);
      channelPidfileReserved = true;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err) {
        const code = (err as { code?: unknown }).code;
        if (code === 'EEXIST') {
          const info = channelServicePidfile.readServiceInfo();
          if (info) {
            throw channelServicePidfileConflictError(info);
          }
          try {
            writeServeChannelReservation(
              channelServicePidfile,
              channelPidfileNames,
            );
            channelPidfileReserved = true;
            return;
          } catch (retryErr) {
            if (
              retryErr &&
              typeof retryErr === 'object' &&
              'code' in retryErr &&
              (retryErr as { code?: unknown }).code === 'EEXIST'
            ) {
              // The locked exclusive-create check rethrows EEXIST for a live
              // holder that acquired the lease after the last read, carrying
              // that record out. Recover the holder identity so the boot gate
              // latches on a real holder; only an unidentifiable owner is the
              // transient starting race. Re-read as a fallback in case the
              // carrier was lost in transit.
              const holder =
                (retryErr as { channelServiceHolder?: ServiceInfo })
                  .channelServiceHolder ??
                channelServicePidfile.readServiceInfo();
              if (holder) {
                throw channelServicePidfileConflictError(holder);
              }
              throw channelServiceStartingConflictError();
            }
            throw retryErr;
          }
        }
      }
      throw err;
    }
  };
  validateRateLimitOptions(opts);

  // Catch the `--hostname localhost:4170` / `127.0.0.1:4170`
  // typo BEFORE the loopback / token check so the operator sees a
  // useful "did you mean --port?" message instead of "Refusing to
  // bind localhost:4170:0 without a bearer token". Unbracketed input
  // with exactly one `:` is the unambiguous host:port shape — raw
  // IPv6 literals always have two-or-more `:` (the shortest is `::`),
  // and bracketed IPv6 is handled by its own form check below.
  assertServeHostnameNotPortSyntax(opts.hostname);

  // TLS is both-or-nothing: a cert without a key (or vice versa) can't
  // start an HTTPS listener, so fail loud at boot instead of silently
  // falling back to plain HTTP — the operator asked for TLS and a silent
  // downgrade would serve the web shell over an insecure transport they
  // believe is encrypted.
  let tlsOptions: { cert: Buffer; key: Buffer } | undefined;
  let tlsCertPath: string | undefined;
  const loadedServingTls = loadServingTlsFiles(opts.tlsCert, opts.tlsKey);
  if (loadedServingTls) {
    tlsOptions = { cert: loadedServingTls.cert, key: loadedServingTls.key };
    // Workers are forked with `cwd: opts.workspace`, so a relative --tls-cert
    // would resolve against the worker's cwd instead of the daemon's and load
    // nothing. Resolve once here, against the cwd the daemon just read it with.
    tlsCertPath = loadedServingTls.certPath;
  }

  if (!isLoopbackBind(opts.hostname) && !token) {
    throw new Error(
      `Refusing to bind ${opts.hostname}:${opts.port} without a bearer ` +
        `token (an explicitly empty --token or ${QWEN_SERVER_TOKEN_ENV} ` +
        `counts as none, since a blank source never generates one). Set ` +
        `${QWEN_SERVER_TOKEN_ENV} or pass --token, or rebind to loopback ` +
        `(127.0.0.0/8, localhost, ::1, or [::1]).`,
    );
  }
  // `--require-auth` is validated right after operator settings & OAuth load.

  if (opts.allowPrivateAuthBaseUrl) {
    writeStderrLine(
      'qwen serve: --allow-private-auth-base-url enabled; ' +
        '/workspace/auth/provider may install localhost/private-network ' +
        'model endpoints. Use only for local development with trusted clients.',
    );
  }

  const validateAndCanonicalizeWorkspace =
    validateAndCanonicalizeWorkspaceInput;

  // Resolve the bound workspace list. The first explicit workspace remains the
  // primary workspace for legacy APIs; later workspaces are isolated secondary
  // runtimes.
  const isReservedConversationWorkspace = (candidate: string): boolean =>
    isReservedConversationWorkspacePath(
      candidate,
      liveConversationWorkspace.rootPath,
    );
  const reservedRawWorkspace = rawWorkspaces.find((workspace) =>
    isReservedConversationWorkspace(workspace),
  );
  if (reservedRawWorkspace) {
    throw new Error(
      `Workspace ${JSON.stringify(
        reservedRawWorkspace,
      )} is reserved for Conversations.`,
    );
  }
  const workspaceInputs = rawWorkspaces.map((workspace, index) => ({
    raw: workspace,
    cwd: validateAndCanonicalizeWorkspace(workspace),
    displayName: undefined as string | undefined,
    removable: index > 0,
    startup: true,
    registrationIds: [] as string[],
  }));
  const boundWorkspace = workspaceInputs[0]!.cwd;

  // Keep duplicate/nested rejection after realpath canonicalization so symlink
  // aliases cannot create two runtimes for one physical workspace.
  validateDistinctNonNestedWorkspaces(
    workspaceInputs.map((workspace) => workspace.cwd),
  );
  if (workspaceInputs.length > opts.maxRegisteredWorkspaces!) {
    throw new Error(
      `At most ${opts.maxRegisteredWorkspaces} --workspace values may be registered.`,
    );
  }
  // Resolve one budget for journal growth and the fixed child partition.
  opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
    budgetMb: opts.memoryBudgetMb,
  });
  if (
    (opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce') &&
    deps.bridge
  ) {
    throw new TypeError(
      'ACP admission cannot be combined with an injected bridge.',
    );
  }
  const admissionPolicy =
    opts.childHeapMode === 'admit' || opts.childHeapMode === 'enforce'
      ? createChildHeapPolicy({
          budget: opts.daemonMemoryBudget,
          mode: opts.childHeapMode,
        })
      : undefined;
  if (
    opts.daemonMemoryBudget.budgetSource === 'flag' ||
    opts.daemonMemoryBudget.insufficientMemory
  ) {
    writeStderrLine(formatMemoryBudgetStderr(opts.daemonMemoryBudget));
  }
  // Adaptive live-journal growth: sessions whose in-flight turn outgrows
  // the journal caps can grow into a daemon-wide pool (derived once from
  // the memory budget and shared by every bridge), instead of silently
  // truncating the live replay window (the canonical case: one turn fanning
  // out many concurrent subagents). An operator-pinned journal flag
  // disables growth — explicit config wins — as does a budget with no
  // usable pool (insufficient host, no headroom after the root reserve).
  const journalGrowthPoolMbValue =
    opts.daemonMemoryBudget !== undefined
      ? serveJournalGrowthPoolMb({
          budget: opts.daemonMemoryBudget,
          maxJournalEvents: opts.maxJournalEvents,
          maxJournalBytes: opts.maxJournalBytes,
        })
      : 0;
  const journalGrowthPoolBytes =
    journalGrowthPoolMbValue > 0
      ? journalGrowthPoolMbValue * 1024 * 1024
      : undefined;
  // ONE aggregate pool for the whole daemon: every bridge registers its
  // live-session cap enumerator here and receives the aggregator, so each
  // bridge's growth advisor accounts every sharing session — across all
  // workspaces — against the same pool instead of holding its own copy.
  const journalGrowthSessionLimitProviders = new Set<
    () => readonly JournalGrowthSessionLimit[]
  >();
  const journalGrowthSessionLimits =
    (): readonly JournalGrowthSessionLimit[] => {
      const limits: JournalGrowthSessionLimit[] = [];
      for (const provider of journalGrowthSessionLimitProviders) {
        limits.push(...provider());
      }
      return limits;
    };
  const registerJournalGrowthSessionLimits = (
    provider: () => readonly JournalGrowthSessionLimit[],
  ): (() => void) => {
    journalGrowthSessionLimitProviders.add(provider);
    return () => {
      journalGrowthSessionLimitProviders.delete(provider);
    };
  };
  const reservedStartupWorkspace = workspaceInputs.find((workspace) =>
    isReservedConversationWorkspace(workspace.cwd),
  );
  if (reservedStartupWorkspace) {
    throw new Error(
      `Workspace ${JSON.stringify(
        reservedStartupWorkspace.raw,
      )} is reserved for Conversations.`,
    );
  }
  let workspaceRegistrationStore = deps.workspaceRegistrationStore;
  const skippedRegistrations = new Map<string, string>();
  // Snapshot before the restore loop below pushes persisted records into
  // `workspaceInputs`, so the overflow diagnostic can tell the operator which
  // component they can actually shrink.
  const explicitWorkspaceCount = workspaceInputs.length;
  if (
    workspaceRegistrationStore === undefined &&
    process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] !== '1'
  ) {
    const { WorkspaceRegistrationStore } = await import(
      './workspace-registration-store.js'
    );
    workspaceRegistrationStore = new WorkspaceRegistrationStore(boundWorkspace);
  }
  if (workspaceRegistrationStore) {
    try {
      const stored = await workspaceRegistrationStore.read();
      for (const storedWorkspace of stored.workspaces) {
        const registrationId = workspaceRegistrationId(storedWorkspace);
        const displayName = stored.displayNames?.[registrationId];
        if (isReservedConversationWorkspace(storedWorkspace)) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path is reserved for Conversations`,
          );
          continue;
        }
        let cwd: string;
        try {
          cwd = validateAndCanonicalizeWorkspace(storedWorkspace);
          if (
            stored.historyBindings?.[registrationId] &&
            cwd !== storedWorkspace
          ) {
            throw new Error('Persisted workspace path was redirected');
          }
          readSshWorkspace(cwd);
        } catch (err) {
          if (stored.historyBindings?.[registrationId]) {
            skippedRegistrations.set(registrationId, storedWorkspace);
          }
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        if (isReservedConversationWorkspace(cwd)) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path is reserved for Conversations`,
          );
          continue;
        }
        const existingInput = workspaceInputs.find(
          (workspace) => workspace.cwd === cwd,
        );
        if (existingInput) {
          existingInput.registrationIds.push(registrationId);
          existingInput.displayName ??= displayName;
          continue;
        }
        const nested = workspaceInputs.some(
          (workspace) =>
            isWithinRoot(cwd, workspace.cwd) ||
            isWithinRoot(workspace.cwd, cwd),
        );
        if (nested) {
          writeStderrLine(
            `qwen serve: skipping persisted workspace registration ${JSON.stringify(
              storedWorkspace,
            )}: path nests with an explicit or earlier restored workspace`,
          );
          continue;
        }
        workspaceInputs.push({
          raw: storedWorkspace,
          cwd,
          displayName,
          removable: true,
          startup: false,
          registrationIds: [registrationId],
        });
      }
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read persisted workspace registrations: ${
          err instanceof Error ? err.message : String(err)
        }; continuing with explicit workspaces only`,
      );
    }
  }
  if (workspaceInputs.length > opts.maxRegisteredWorkspaces!) {
    throw new Error(
      `${explicitWorkspaceCount} explicit + ${
        workspaceInputs.length - explicitWorkspaceCount
      } restored workspaces exceed the configured limit of ${opts.maxRegisteredWorkspaces}. ` +
        'Restart with the previous capacity, forget registrations and reduce explicit --workspace values before lowering the limit. The registration store was not changed.',
    );
  }
  if (workspaceInputs.length > 1 && deps.bridge) {
    throw new Error(
      'Injected bridge dependencies are only supported with a single workspace; ' +
        'multiple --workspace values require runQwenServe to construct one bridge per workspace.',
    );
  }
  // Canonicalize ONCE here so `/capabilities` and the POST /session
  // fallback (both via server.ts) AND the bridge agree on the same
  // path. Without this, server.ts and the bridge each compute
  // `boundWorkspace` independently; on symlinks or case-insensitive
  // filesystems the bridge's `realpathSync.native` form diverges from
  // server.ts's raw `opts.workspace` and clients see one path on
  // `/capabilities` but another on `POST /session` responses.

  // Read a lightweight settings summary once at boot for startup-time fields
  // used before the full runtime settings loader is allowed onto the hot path.
  const getStartupFastPathGlobalScopes =
    createServeFastPathGlobalScopesSnapshotReader(bootOperatorSandboxSettings);
  let contextFilenameForInit: string | undefined;
  let permissionPolicy: PermissionPolicy | undefined;
  let permissionConsensusQuorum: number | undefined;
  let bootSettings: ServeFastPathSettings | undefined;
  let sessionArtifactsPersistenceAvailable = true;
  try {
    bootSettings =
      deps.bootSettings ??
      loadServeFastPathSettings(boundWorkspace, {
        globalScopesSnapshot: getStartupFastPathGlobalScopes(),
        onWorkspaceSettingsError: (error) => {
          writeStderrLine(
            `qwen serve: ignoring unreadable workspace settings for ${boundWorkspace} ` +
              `(${error.message}); operator settings are still applied.`,
          );
        },
      });
    sessionArtifactsPersistenceAvailable =
      sessionArtifactsPersistenceAvailableFromSettings(bootSettings);
    contextFilenameForInit = extractContextFilename(
      bootSettings.context?.fileName,
    );
    const policyConfig = bootSettings.policy ?? {};
    const resolved = validatePolicyConfig(policyConfig);
    permissionPolicy = resolved.permissionPolicy;
    permissionConsensusQuorum = resolved.permissionConsensusQuorum;
  } catch (err) {
    // Invalid policy values must fail startup loudly. Discriminate by
    // error class rather than substring-matching the message.
    if (
      err instanceof InvalidPolicyConfigError ||
      err instanceof InvalidExecutionSandboxConfigError
    ) {
      throw err;
    }
    // All other settings-read failures (corrupted JSON, transient
    // disk IO) fall back to defaults so the daemon stays bootable.
    writeStderrLine(
      `qwen serve: could not read settings for context.fileName / ` +
        `policy.* / serve.channels / serve.tokenQr / serve.maxSessions ` +
        `(${err instanceof Error ? err.message : String(err)}); ` +
        `falling back to defaults. Restart with a valid settings.json ` +
        `to apply context.fileName / policy.* / serve.channels / ` +
        `serve.tokenQr / serve.maxSessions overrides.`,
    );
  }
  if (opts.maxSessions === undefined) {
    const settingsMaxSessions = maxSessionsFromSettings(bootSettings?.serve);
    if (settingsMaxSessions !== undefined) {
      opts.maxSessions = settingsMaxSessions;
    }
  }
  const pinnedExecutionSandbox = await sandbox.finalizeBoot(
    opts,
    bootSettings,
    workspaceInputs,
  );
  // Resolved here, outside the settings try/catch, so an invalid action
  // template refuses startup the way an invalid policy does: a typo that
  // silently disabled delivery would be worse than a loud failure. The
  // module is imported dynamically to stay out of the fast path's pre-listen
  // closure, like every other runtime server module.
  const prWatchConfigMod = await import('./server/pr-watch-config.js');
  const sessionPrWatchConfig = prWatchConfigMod.resolveSessionPrWatchConfig(
    bootSettings?.serve?.sessionPrWatch,
    process.env,
    writeStderrLine,
  );
  const autofixPrConfig = prWatchConfigMod.resolveAutofixPrConfig(
    bootSettings?.serve?.autofixPr,
    writeStderrLine,
  );
  const [
    { AutofixConcurrencyGate },
    { peekRegisteredAutofixOwner },
    { PrRepairModelRouter },
  ] = await Promise.all([
    import('./server/autofix-concurrency-gate.js'),
    import('./server/autofix-watch-owner-cache.js'),
    import('./server/pr-repair-model-router.js'),
  ]);
  const autofixConcurrencyGate = new AutofixConcurrencyGate({
    registeredOwner: peekRegisteredAutofixOwner,
    maxConcurrentRounds: autofixPrConfig.maxConcurrentRounds,
    centralDriverEnabled: autofixPrConfig.centralDriver,
    onLeaseExpired: (e) =>
      writeStderrLine(`[daemon] autofix lease expired: ${e.prKey}`),
    onRunnerError: (e, err) =>
      writeStderrLine(
        `[daemon] autofix round error (${e.prKey}): ${String(err)}`,
      ),
  });
  // One locale for both PR-watch seams, read once at boot like the channel
  // worker reads it at startup. The resolver is import-free so it stays out of
  // the channel runtime's dependency chain.
  const sessionPrWatchLanguage = resolveChannelLocale(
    bootSettings?.general?.language,
  );
  // Init daemon logger early so all subsequent lifecycle events
  // (bridge spawn diagnostics, shutdown errors) are captured to file.
  const daemonLogBaseDir = await resolveDaemonLogBaseDirForRun(
    { deps, bootSettings, boundWorkspace },
    loadCoreRuntime,
  );
  const daemonLog: DaemonLogger = await initDaemonLogger({
    boundWorkspace,
    baseDir: daemonLogBaseDir,
  });
  loggerLifecycle.initialized(daemonLog);
  const prRepairModelRouter = new PrRepairModelRouter(autofixPrConfig.repair, {
    log: (message) => daemonLog.warn(message),
  });
  let remoteOAuthRuntime: RemoteOAuthRuntime | undefined;
  // Managed local front doors stay bearer-token-only and reject
  // --oauth-config; never bootstrap remote OAuth from ambient settings/env.
  if (
    !deps.managedLocalWeb &&
    (opts.oauthConfig ||
      daemonRuntimeBaseEnv['QWEN_SERVE_OAUTH_CONFIG'] ||
      bootSettings?.serve?.oauth !== undefined ||
      (opts.requireAuth && !token))
  ) {
    const { bootstrapRemoteOAuthRuntime } = await import(
      './remote-oauth/bootstrap.js'
    );
    remoteOAuthRuntime = bootstrapRemoteOAuthRuntime({
      oauthConfigPath: opts.oauthConfig,
      settingsOAuth: bootSettings?.serve?.oauth,
      profile: opts.profile,
      requireAuth: opts.requireAuth,
      token,
      tokenEnvName: QWEN_SERVER_TOKEN_ENV,
      env: daemonRuntimeBaseEnv,
      daemonLogBaseDir,
      daemonLog,
      writeStderrLine,
    });
    if (remoteOAuthRuntime && opts.enableSessionShell === true) {
      sessionShellCommandEnabled = true;
    }
  }
  // Validate `--allow-origin` patterns at boot so
  // operators discover typos before the daemon advertises
  // `allow_origin` to clients. Each entry must be either `*` or a value
  // that round-trips through `new URL(...).origin` — see
  // `parseAllowOriginPatterns` JSDoc for the strict-by-intent rationale.
  // The parsed `ParsedAllowOriginPatterns` is then re-derived in
  // `createServeApp` to avoid threading an extra option shape through;
  // re-parsing is O(n) over operator-listed patterns and only happens
  // once at boot. This runs after OAuth bootstrap so an OAuth-enabled
  // deployment (`remoteOAuthRuntime`, regardless of `allowBearer`) admits a
  // non-loopback exact origin without an unused bearer token; `*` and loopback
  // port wildcards still require a token.
  if (opts.allowOrigins && opts.allowOrigins.length > 0) {
    // `InvalidAllowOriginPatternError` already names the bad pattern
    // and the canonical form; surface it verbatim.
    const parsed = parseAllowOriginPatterns(opts.allowOrigins);
    // A token (any source: --token, env, --require-auth) makes the bearer the
    // security boundary for wildcard and remotely hosted browser origins.
    if (parsed.allowAny && !token) {
      throw new Error(
        `Refusing to start with --allow-origin '*' but no bearer token ` +
          `configured. '*' admits any cross-origin browser to the API; ` +
          `without a token, any local page can drive the daemon. Set ` +
          `${QWEN_SERVER_TOKEN_ENV} or pass --token, or list specific ` +
          `origins instead of '*'.`,
      );
    }
    if (
      parsed.loopbackPortWildcards &&
      parsed.loopbackPortWildcards.length > 0 &&
      !token
    ) {
      throw new Error(
        `Refusing to start with a loopback port wildcard in --allow-origin ` +
          `but no bearer token configured. A port wildcard admits any page ` +
          `served from that loopback host, on any port; without a token, any ` +
          `local page can drive the daemon. Set ${QWEN_SERVER_TOKEN_ENV} or ` +
          `pass --token, or list specific origins instead.`,
      );
    }
    const nonLoopbackHttpOrigin = findNonLoopbackHttpOrigin(parsed);
    if (nonLoopbackHttpOrigin && !token && !remoteOAuthRuntime) {
      throw new Error(
        `Refusing to start with --allow-origin ${JSON.stringify(
          nonLoopbackHttpOrigin,
        )} but no bearer token configured. Non-loopback HTTP(S) browser ` +
          `origins can drive the full operator API, including code execution ` +
          `as the daemon user. Set ${QWEN_SERVER_TOKEN_ENV}, pass --token, ` +
          `configure remote OAuth, or use a loopback origin.`,
      );
    }
    writeStderrLine(
      `qwen serve: --allow-origin: ${opts.allowOrigins.join(', ')}` +
        (parsed.allowAny
          ? ' (WARNING: `*` admits any cross-origin browser — bearer ' +
            'token gates API routes; the Web Shell static assets stay ' +
            'pre-auth in every mode unless --no-web, and /health stays ' +
            'pre-auth on loopback unless --require-auth is set)'
          : trustedLoopbackMode && !remoteOAuthRuntime
            ? ' (WARNING: these browser origins receive full API authority ' +
              'without a bearer token in trusted loopback mode and can ' +
              'execute code as the daemon user)'
            : parsed.loopbackPortWildcards &&
                parsed.loopbackPortWildcards.length > 0
              ? ' (WARNING: a loopback port wildcard admits any page served ' +
                'from that loopback host, on any port; the bearer token still ' +
                'gates API routes)'
              : ''),
    );
  }
  const externallyConfigured = !isLoopbackBind(opts.hostname);
  const primaryOriginBoot =
    externallyConfigured || bootSettings?.serve?.allowedOrigins !== undefined
      ? (
          await import('./primary-origin-approval.js')
        ).createPrimaryOriginBootState({
          rawValue: bootSettings?.serve?.allowedOrigins,
          scopes: bootSettings?.serveAllowedOriginScopes,
          externallyConfigured,
          authConfigured: Boolean(token || remoteOAuthRuntime),
          environment: daemonRuntimeBaseEnv,
          onMessage: writeStderrLine,
        })
      : undefined;
  let channelSelectionFromSettings = false;
  // An explicit `--channel` selection bounds what this daemon hosts, at boot
  // and afterwards, so it has to be remembered before the settings restore
  // below can overwrite `opts.channelSelection` with its own.
  const channelSelectionFromFlag = opts.channelSelection !== undefined;
  // Which workspace a channel name belongs to when ownership is otherwise
  // ambiguous. Two layers: the boot hints record the workspace that listed the
  // name in its own `serve.channels` and never change, and the committed groups
  // layer over them so a later runtime change resolves the way the running
  // groups do. A commit only overrides the names it carries, so a channel
  // toggled off and back on still resolves the way it did at boot instead of
  // turning ambiguous until the next restart. A boot hint naming a workspace
  // that is no longer registered is inert: `resolveChannelWorkspaceGroups` only
  // takes a hint that matches one of the live owners.
  const bootChannelOwnerHints = new Map<string, string>();
  let channelOwnerHints: ReadonlyMap<string, string> = new Map();
  // Names a non-primary workspace contributed, which may be dropped instead of
  // stranding the other workspaces. Empty for an explicit `--channel`
  // selection and for every runtime change, both of which stay fail-fast.
  let channelStartupTolerantNames: ReadonlySet<string> = new Set();
  // Workspaces whose own `serve.channels` this daemon has already restored
  // after boot. A workspace is restored once per daemon: activation fires
  // again when a workspace is removed and registered again, or when its trust
  // is re-materialized, and repeating the restore there would undo an operator
  // who stopped one of those channels in between.
  const lateRestoredWorkspaces = new Set<string>();
  // Every workspace that listed each boot name in its own `serve.channels`, so
  // a name the boot restore drops is reported against the workspaces that
  // asked for it.
  let bootChannelClaimants: ReadonlyMap<string, readonly string[]> = new Map();
  // `serve.channels` names this daemon did not bring up, for the workspace
  // channel list and daemon status: a name that failed to restore never joins
  // the committed selection, so neither would otherwise see it.
  //
  // A record retires by itself once the state it describes is no longer true,
  // rather than on an event: the name can be committed later by another
  // workspace's restore, and the workspace can be disposed while its own
  // restore is still queued on the channel-control lane, so there is no one
  // event to hook. An unavailable registry means the daemon is still coming
  // up, which is not evidence that a workspace has gone.
  const channelRestoreFailures = createChannelRestoreFailures({
    isStale: (failure) => {
      if (
        channelWorkerManager?.committedChannelNames().includes(failure.channel)
      ) {
        return true;
      }
      const registry = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
        'workspaceRegistry'
      ] as WorkspaceRegistry | undefined;
      return registry
        ? !registry.getByWorkspaceCwd(failure.workspaceCwd)
        : false;
    },
  });
  // Whether an operator stopped channel hosting through `DELETE
  // /workspace/channel`. The manager cannot say so on its own: one created by
  // a read — listing channels creates it — and one whose hosting was stopped
  // both report `enabled: false, selection: null`, and so does one whose own
  // late restore failed. So the stop is recorded where it happens, only when
  // it actually stopped something, and cleared only by a selection that
  // commits.
  let channelHostingStoppedByOperator = false;
  // A boot restore declined because another instance held the channel-service
  // lease must bind late restores for the whole run: the runtime lease re-check
  // only sees the pidfile's current state, so once the holder's record is gone
  // (holder exit, stale sweep) a registering workspace would otherwise re-admit
  // the very channels boot refused (#17479). Cleared only by a selection that
  // commits, like the operator stop above.
  let channelHostingDeclinedByConflict = false;
  // The boot warn naming the conflicting holder rotates out on a long-running
  // daemon; keep the sanitized reason so every later skip restates it instead
  // of leaving the operator unable to tell a recorded decision from a bug.
  let channelDeclineReason: string | undefined;
  const reportConfiguredChannelStartupFailure = (error: unknown): void => {
    const message = sanitizeLogText(
      redactLogCredentials(
        error instanceof Error ? error.message : String(error),
      ),
      512,
    );
    const detail = /[.!?]$/.test(message) ? message : `${message}.`;
    writeStderrLine(
      `qwen serve: workspace serve.channels was not restored: ${detail} ` +
        `Continuing without channels.`,
    );
    daemonLog.warn(
      `workspace serve.channels was not restored: ${detail} Continuing without channels`,
    );
  };
  const reportStartupChannelDiagnostic = (
    diagnostic: StartupChannelDiagnostic,
  ): void => {
    const detail = sanitizeLogText(
      redactLogCredentials(diagnostic.message),
      512,
    );
    if (diagnostic.code === 'invalid_entry') {
      // Matches the pre-multi-workspace behavior: a single unusable entry is
      // an operator typo, not something worth a boot banner.
      daemonLog.warn(detail, { workspaceCwd: diagnostic.workspaceCwd });
      return;
    }
    if (diagnostic.code === 'claimed_by_multiple_workspaces') {
      // Two workspaces listing the same name is what the per-workspace toggle
      // produces, and ownership still resolves from the channel config alone,
      // so the channel usually starts exactly as configured. Only a resolution
      // that actually fails costs the operator a channel, and that reports
      // itself; this one stays out of the boot banner.
      daemonLog.warn(detail, {
        code: diagnostic.code,
        workspaceCwd: diagnostic.workspaceCwd,
        ...(diagnostic.channel ? { channel: diagnostic.channel } : {}),
      });
      return;
    }
    writeStderrLine(
      `qwen serve: workspace ${JSON.stringify(
        diagnostic.workspaceCwd,
      )} serve.channels: ${detail}`,
    );
    daemonLog.warn(`workspace serve.channels not fully restored: ${detail}`, {
      code: diagnostic.code,
      workspaceCwd: diagnostic.workspaceCwd,
      ...(diagnostic.channel ? { channel: diagnostic.channel } : {}),
    });
  };
  const startupChannelWorkspaces = workspaceInputs
    .filter((workspace) => !readSshWorkspace(workspace.cwd))
    .map((workspace, index) => ({
      workspaceCwd: workspace.cwd,
      primary: index === 0,
    }));
  const loadStartupChannelsFor = (workspaceCwd: string): unknown =>
    (workspaceCwd === boundWorkspace
      ? bootSettings
      : loadServeFastPathSettings(workspaceCwd, {
          globalScopesSnapshot: getStartupFastPathGlobalScopes(),
        })
    )?.serve?.channels;
  /**
   * One workspace's own startup channels, for a workspace whose runtime was
   * activated after boot. `primary` is passed through rather than assumed:
   * activation also fires for the primary workspace when its trust is
   * re-materialized, and a primary `all` must not be reported as a workspace
   * that "was not restored".
   */
  const startupChannelsForWorkspace = (workspaceCwd: string): string[] => {
    if (opts.profile === 'hosted-harness' || pinnedExecutionSandbox) return [];
    const restored = resolveStartupChannelSelection({
      // Never the primary workspace, and read from disk rather than from the
      // boot snapshot: this runs long after boot, and the file may have been
      // edited since — through the management API among other things.
      workspaces: [{ workspaceCwd, primary: false }],
      loadStartupChannels: (cwd) =>
        loadServeFastPathSettings(cwd)?.serve?.channels,
    });
    for (const diagnostic of restored.diagnostics) {
      reportStartupChannelDiagnostic(diagnostic);
    }
    return restored.selection?.mode === 'names' ? restored.selection.names : [];
  };
  if (
    opts.profile !== 'hosted-harness' &&
    !pinnedExecutionSandbox &&
    !opts.channelSelection &&
    (bootSettings?.serve?.channels !== undefined ||
      startupChannelWorkspaces.length > 1)
  ) {
    try {
      const restored = resolveStartupChannelSelection({
        workspaces: startupChannelWorkspaces,
        // The fast path already read the primary workspace; every other
        // registered workspace is read here, through the same loader, so a
        // secondary workspace contributes exactly what it would contribute if
        // it were the one the daemon bound to.
        loadStartupChannels: loadStartupChannelsFor,
      });
      for (const diagnostic of restored.diagnostics) {
        reportStartupChannelDiagnostic(diagnostic);
      }
      opts.channelSelection = restored.selection;
      if (opts.channelSelection) {
        channelSelectionFromSettings = true;
        for (const [name, owner] of restored.ownerHints) {
          bootChannelOwnerHints.set(name, owner);
        }
        channelOwnerHints = new Map(bootChannelOwnerHints);
        channelStartupTolerantNames = restored.tolerantNames;
        bootChannelClaimants = restored.claimants;
        channelRuntime = await ensureChannelRuntime();
        daemonLog.info('restoring channels from workspace serve.channels', {
          channels: channelSelectionNames(opts.channelSelection),
          workspaceCwd: boundWorkspace,
          ...(restored.ownerHints.size > 0
            ? {
                // The daemon log renders each field with String(), so an
                // object here would print as "[object Object]".
                requestedByWorkspace: [...restored.ownerHints]
                  .map(([name, owner]) => `${name}@${owner}`)
                  .join(','),
              }
            : {}),
        });
      }
    } catch (error) {
      opts.channelSelection = undefined;
      reportConfiguredChannelStartupFailure(error);
    }
  }
  // Per-workspace .env loads keep running after boot (skill status, voice
  // capability checks, settings reloads); boot stderr is long gone by then,
  // so fresh loader-key rejections must land in the durable daemon log or
  // they vanish without a diagnostic.
  const loaderRejectionReporter: LoaderKeyRejectionReporter = (
    source,
    freshKeys,
  ) => {
    daemonLog.warn(
      'rejected loader-affecting env keys; they were not applied',
      {
        source,
        rejectedKeys: freshKeys,
      },
    );
  };
  setLoaderKeyRejectionReporter(loaderRejectionReporter);
  loggerLifecycle.reporterInstalled(loaderRejectionReporter);
  // Boot stderr rarely survives desktop/systemd daemon launches, so persist
  // the scrub decision in the durable daemon log as well.
  if (scrubbedLoaderEnvKeys.length > 0) {
    daemonLog.info(
      'scrubbed inherited loader env vars from the daemon process; ' +
        'session subprocesses will not inherit them',
      { removedKeys: scrubbedLoaderEnvKeys },
    );
  }
  // The serve fast path rejects loader keys before this logger exists, and
  // its stderr warnings rarely survive desktop/systemd launches either.
  const fastPathRejectedLoaderKeys = consumeServeFastPathRejectedLoaderKeys();
  if (fastPathRejectedLoaderKeys.length > 0) {
    daemonLog.info(
      'rejected loader-affecting env keys during serve fast-path boot; ' +
        'they were not applied to the daemon process',
      { rejectedKeys: fastPathRejectedLoaderKeys },
    );
  }
  let loggerPublished = false;
  let loggerSignalOwned = false;
  writeStderrLine(
    `qwen serve: daemon log → ${daemonLog.getLogPath() || '(disabled)'}`,
  );

  // The MCP client guardrails enforce in the ACP child process (where
  // `McpClientManager` lives), not the daemon. Forward the budget
  // config via env vars so the child's `readBudgetFromEnv()` picks
  // them up. Use per-handle env overrides via
  // `BridgeOptions.childEnvOverrides` instead of mutating global
  // `process.env`, so concurrent embedded daemons don't race.
  if (opts.mcpClientBudget !== undefined) {
    if (
      !Number.isFinite(opts.mcpClientBudget) ||
      !Number.isInteger(opts.mcpClientBudget) ||
      opts.mcpClientBudget <= 0
    ) {
      throw new TypeError(
        `Invalid mcpClientBudget: ${opts.mcpClientBudget}. Must be a positive integer.`,
      );
    }
  }
  if (opts.mcpBudgetMode === 'enforce' && opts.mcpClientBudget === undefined) {
    throw new Error(
      'mcpBudgetMode="enforce" requires a positive mcpClientBudget. ' +
        'Pass mcpClientBudget=N, or set mcpBudgetMode to "warn" or "off".',
    );
  }
  if (opts.maxPendingPromptsPerSession !== undefined) {
    if (!isNonNegativeIntegerOrInfinity(opts.maxPendingPromptsPerSession)) {
      throw new TypeError(
        `Invalid maxPendingPromptsPerSession: ${opts.maxPendingPromptsPerSession}. Must be a non-negative integer (0 / Infinity = unlimited).`,
      );
    }
  }
  validateServeTuningBounds(opts);
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  opts.sessionRestoreTimeoutMs = sessionRestoreTimeoutMs;
  const rawExternalToolGuard = (opts as { externalToolGuard?: unknown })
    .externalToolGuard;
  if (
    rawExternalToolGuard !== undefined &&
    (typeof rawExternalToolGuard !== 'object' ||
      rawExternalToolGuard === null ||
      (rawExternalToolGuard as { mode?: unknown }).mode !== 'required')
  ) {
    throw new TypeError(
      "Invalid externalToolGuard: omit it for off mode or set mode to 'required'.",
    );
  }
  opts.maxTotalSessions ??= deriveDefaultMaxTotalSessions(
    opts.maxSessions,
    workspaceInputs.length,
    opts.maxRegisteredWorkspaces!,
  );
  // Per-handle env overrides: `undefined` value means "scrub this
  // var from the child env" — important when a different daemon
  // in the same process set the var globally previously. Always
  // set both keys explicitly (to value or `undefined`) so each
  // child's MCP budget env is fully determined by this handle's
  // options, with no inheritance from process.env's current state.
  //
  // If the daemon parent process has the pool kill switch
  // (`QWEN_SERVE_NO_MCP_POOL=1`) in its own env, infer
  // `mcpPoolActive: false` so the capabilities envelope drops the
  // `mcp_workspace_pool` + `mcp_pool_restart` tags.
  const inheritedNoPool = process.env['QWEN_SERVE_NO_MCP_POOL'] === '1';
  if (opts.mcpPoolActive === undefined && inheritedNoPool) {
    opts.mcpPoolActive = false;
  }
  let externalToolGuardHandler: ExternalToolGuardHandler | undefined;
  if (opts.externalToolGuard?.mode === 'required') {
    if (deps.bridge) {
      throw new Error(
        'Required external tool guarding cannot be combined with an injected bridge.',
      );
    }
    const { RequiredExternalToolGuard } = await import(
      './external-tool-guard-provider.js'
    );
    const provider = new RequiredExternalToolGuard({
      endpoint: opts.externalToolGuard.endpoint,
      token: opts.externalToolGuard.token,
      ...(opts.externalToolGuard.timeoutMs !== undefined
        ? { timeoutMs: opts.externalToolGuard.timeoutMs }
        : {}),
    });
    await provider.initialize();
    externalToolGuardHandler = provider.prepare;
    writeStderrLine(
      'qwen serve: required external tool guard handshake succeeded.',
    );
  }
  // Keep the guard's core helper imports out of the serve fast-path bundle.
  const { createDaemonToolGuard } = await import(
    './daemon-git-worktree-guard.js'
  );
  const daemonToolGuardHandler = pinnedExecutionSandbox
    ? undefined
    : createDaemonToolGuard(externalToolGuardHandler);
  const childEnvOverrides: Record<string, string | undefined> = {
    QWEN_SERVE_MCP_CLIENT_BUDGET:
      opts.mcpClientBudget !== undefined
        ? String(opts.mcpClientBudget)
        : undefined,
    QWEN_SERVE_MCP_BUDGET_MODE: opts.mcpBudgetMode,
    QWEN_SERVE_CDP_TUNNEL_OVER_WS: opts.cdpTunnelOverWs ? '1' : undefined,
    // The Conversations marker is enable-only and scoped to the
    // live-conversation bridge below; every other runtime's child must not
    // inherit it from the daemon's own environment.
    [PRIVATE_CONVERSATIONS_RUNTIME_ENV]: undefined,
    [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: pinnedExecutionSandbox
      ? undefined
      : EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]:
      !pinnedExecutionSandbox && externalToolGuardHandler
        ? EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE
        : undefined,
  };

  const cliVersionPromise = getServeHost().getVersion();
  let cliVersion: string | undefined;

  const diagnosticSink = (line: string, level?: 'info' | 'warn' | 'error') =>
    daemonLog.raw(line, level);

  let actualPort = opts.port;
  const discoveryTracker = createDaemonDiscoveryTracker({
    getPort: () => actualPort,
    onSyncError: (err) =>
      daemonLog.warn('failed to update daemon discovery record workspaces', {
        error: err instanceof Error ? err.message : String(err),
      }),
  });
  const removeDiscoveryRecord = discoveryTracker.remove;

  // Resolve the built Web Shell SPA so createServeApp can mount the UI at the
  // daemon root. --no-web (serveWebShell=false) skips it. Absent assets (e.g.
  // a --cli-only build that omits packages/web-shell) degrade to API-only
  // with a breadcrumb rather than failing the boot.
  const webShellDir =
    opts.serveWebShell === false ? undefined : resolveWebShellDir();
  if (optsIn.requireWebShell && !webShellDir) {
    throw new Error('--open-with-auth requires built Web Shell assets.');
  }
  if (opts.serveWebShell !== false) {
    if (!webShellDir) {
      writeStderrLine(
        'qwen serve: Web Shell assets not found; serving API only. ' +
          'Build the web-shell workspace (npm run build) or pass --no-web to silence this.',
      );
    } else {
      // Positive happy-path breadcrumb so operators can confirm the UI is live
      // (the only other lines are negative-path warnings).
      writeStderrLine(`qwen serve: Web Shell UI served from ${webShellDir}`);
      if (!isLoopbackBind(opts.hostname)) {
        writeStderrLine(
          'qwen serve: Web Shell UI is served WITHOUT auth on a non-loopback ' +
            'bind (the static shell has no secrets; the API stays token-gated). ' +
            'Pass --no-web to disable the UI.',
        );
        // The remote same-origin exception matches the browser's Origin
        // against the scheme and Host the daemon's own socket sees, so it
        // covers direct HTTP and WebSocket requests. ANY intermediary
        // that terminates TLS or rewrites the Host header (nginx's default
        // proxy_set_header, k8s Ingress) presents an Origin this daemon
        // cannot match — name them so the operator is not left with a
        // silently read-only shell. Port translation alone forwards Host
        // verbatim and needs nothing.
        if (!opts.allowOrigins || opts.allowOrigins.length === 0) {
          writeStderrLine(
            'qwen serve: same-origin Web Shell HTTP and WebSocket requests work ' +
              'without --allow-origin. Browsers reaching the daemon through a ' +
              'TLS-terminating proxy still need --allow-origin <origin>. A plain-HTTP ' +
              'intermediary that rewrites the Host header (nginx default ' +
              'proxy_set_header, k8s Ingress) needs --allow-origin <origin> ' +
              'for the origin the browser sees, unless it forwards Host ' +
              'verbatim; port translation alone (ssh -L, docker -p) is fine.',
          );
        }
      }
    }
  }
  // webShellDir is already undefined whenever serveWebShell === false, so this
  // collapses to "did we resolve real assets".
  const webShellMounted = !!webShellDir;
  const serveAppLifecycle = new ServeAppLifecycleController();
  const liveDiscoveryStableBaseDir = path.resolve(
    deps.liveDiscoveryStableBaseDir ?? path.join(os.homedir(), '.qwen'),
  );
  let resolveServeAppStartup!: () => void;
  let rejectServeAppStartup!: (error: Error) => void;
  let serveAppStartupSettled = false;
  const serveAppStartupReady = new Promise<void>((resolve, reject) => {
    resolveServeAppStartup = resolve;
    rejectServeAppStartup = reject;
  });
  void serveAppStartupReady.catch(() => undefined);
  const markServeAppStartupReady = (): void => {
    if (serveAppStartupSettled) return;
    serveAppStartupSettled = true;
    resolveServeAppStartup();
  };
  const markServeAppStartupFailed = (error: Error): void => {
    if (serveAppStartupSettled) return;
    serveAppStartupSettled = true;
    rejectServeAppStartup(error);
  };
  let runtimeApp: Application | undefined;
  let runtimeAppForCleanup: Application | undefined;
  let bootstrapApp: Application | undefined = undefined;
  let getWorkspaceRuntimeCoordinatorIfSupported:
    | (typeof import('./workspace-runtime-coordinator.js'))['getWorkspaceRuntimeCoordinatorIfSupported']
    | undefined;
  let flushTranscriptIndexWrites: (() => Promise<void>) | undefined;
  let activeModelRouteHealthTracker: ModelRouteHealthTracker | undefined;
  let bridgeRef: AcpSessionBridge | undefined = deps.bridge;
  let managedProcessRegistry: ProcessRegistry | undefined;
  let managedStandbyPool:
    | ReturnType<
        (typeof import('./acp-standby-controller.js'))['createServeAcpStandbyPool']
      >
    | undefined;
  // Held for daemon status: `observe` mode's whole product is the would-be
  // refusal count, which is useless unless it can be read back out.
  let managedChildHeapPolicy: ChildHeapPolicy | undefined;
  const internalRuntimeBridgesForCleanup: AcpSessionBridge[] = [];
  let daemonEventLoopMonitor:
    | ReturnType<CoreRuntime['startEventLoopLagMonitor']>
    | undefined;
  // Daemon Status metrics-ring sampler: a fixed-cadence timer that seals a
  // bucket plus the window-scoped event-loop histogram it resets each seal.
  // Torn down together with the event-loop monitor on runtime restart/stop.
  let daemonMetricsSampler: { dispose(): void } | undefined;
  // Load-based fresh-session admission monitor: same teardown group as the
  // metrics sampler, recreated per buildRuntime next to the admission
  // controller it feeds.
  let loadAdmissionMonitor: LoadAdmissionMonitor | undefined;
  // Low-frequency sweep refreshing bound-PR state snapshots (open → merged).
  // The refresh module loads via dynamic import (see start site) because it
  // pulls the SessionService chain, which must stay out of the pre-listen
  // static closure; the generation guards dispose-vs-async-start races.
  let sessionPrRefreshTimer: ReturnType<
    typeof import('./server/session-pr-refresh.js').startSessionPrRefreshTimer
  >;
  let sessionPrRefreshGeneration = 0;
  // Deferred until the timer handle exists AND the hosted channels committed:
  // the timer is created before listen and the alias needs the channel groups,
  // so checking either earlier reports the wrong thing. One-shot.
  let warnPrWatchWithoutTimer: (() => void) | undefined;
  // Kept separately from the timer handle: the event-loop-monitor cleanup
  // disposes and clears that handle before the lifecycle close runs its drains,
  // but the watch still has to stop in order (timer, in-flight work, owner
  // record). The disposed handle's closure stays valid, and disposing twice is
  // a no-op, so the drain can call it afterwards.
  //
  // A buildRuntime re-entry takes the other path — the monitor cleanup disposes
  // the timer without an ordered stop, so the owner record is left behind. That
  // is safe, not a hole in the ordering: the claim returns `retained` for a
  // record whose pid is this process and whose process token verifies, so the
  // restarted timer re-adopts it and no second process can overlap.
  let stopPrWatchOnShutdown: (() => Promise<void>) | undefined;
  let diskRegistry: WorkspaceRegistry | undefined;
  const getCurrentStartupWorkspaces = (): string[] => {
    const registry =
      (runtimeApp?.locals?.['workspaceRegistry'] as
        | WorkspaceRegistry
        | undefined) ?? diskRegistry;
    return registry ? startupWorkspaceCwds(registry) : [];
  };
  const diskSpace = createManagedDiskSpaceSource(
    deps.getDiskSpaceSnapshot,
    boundWorkspace,
    () => diskRegistry,
  );
  const hostMemory = createManagedHostMemorySource(deps.getHostMemorySnapshot, {
    getDaemonTreeRssBytes: () =>
      readDaemonTreeRssBytes(() => diskRegistry?.listAll()),
    getBudgetTotalBytes: () =>
      opts.daemonMemoryBudget
        ? opts.daemonMemoryBudget.availableMemoryMb * 1024 * 1024
        : undefined,
  });
  const hostResources = createManagedHostResourceLimitsSource(
    deps.getHostResourceLimitsSnapshot,
  );
  const releaseScannerWorkerMode = acquireSessionScannerWorkerLifecycle();
  serveAppLifecycle.addAppDrain(async () => {
    diskSpace.dispose();
    hostMemory.dispose();
    hostResources.dispose();
    autofixConcurrencyGate.dispose();
    await stopPrWatchOnShutdown?.();
  });
  serveAppLifecycle.addAppDrain(releaseScannerWorkerMode);
  let runtimeStartupError: string | undefined;
  let runtimeStarting: Promise<void> | undefined;
  let sharedSessionReaper: SharedSessionReaper | undefined;
  const branchWorktreeRecoveryTracker = createBranchWorktreeRecoveryTracker({
    onError: (workspace, error) => {
      daemonLog.warn('branch worktree recovery sweep failed', {
        workspace,
        error: deepestErrorMessage(error),
      });
    },
  });
  const scheduleBranchWorktreeRecovery = createBranchWorktreeRecoveryScheduler(
    branchWorktreeRecoveryTracker,
    (message, fields) => daemonLog.warn(message, fields),
  );
  let markRuntimeReady!: () => void;
  let markRuntimeFailed!: (err: Error) => void;
  let runtimeStartupSettled = false;
  let startRuntimeAfterHealth: (() => void) | undefined;
  let startRuntimeForRequest: (() => boolean) | undefined;
  const deferRuntimeUntilFirstHealth =
    deps.resolveOnListen === true &&
    deps.deferRuntimeUntilFirstHealth === true &&
    optsIn.standbyOnly !== true;
  const runtimeReady = new Promise<void>((resolve, reject) => {
    markRuntimeReady = () => {
      resolve();
      branchWorktreeRecoveryTracker.startPending();
    };
    markRuntimeFailed = reject;
  });
  void runtimeReady.catch(() => {});
  const disposeDaemonEventLoopMonitor = (): void => {
    const monitors = [
      ['event loop monitor', daemonEventLoopMonitor],
      ['metrics sampler', daemonMetricsSampler],
      ['load admission monitor', loadAdmissionMonitor],
    ] as const;
    daemonEventLoopMonitor = undefined;
    daemonMetricsSampler = undefined;
    loadAdmissionMonitor = undefined;
    const prRefreshTimer = sessionPrRefreshTimer;
    sessionPrRefreshTimer = undefined;
    sessionPrRefreshGeneration += 1;
    prRefreshTimer?.dispose();
    for (const [label, target] of monitors) {
      try {
        target?.dispose();
      } catch (err) {
        daemonLog.warn(
          `${label} dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  };
  let channelWorkerManager: ChannelWorkerManager | undefined;
  let channelWorkerManagerStarting: Promise<ChannelWorkerManager> | undefined;
  let backgroundChannelStarter: BackgroundChannelStarter | undefined;
  let channelControlDraining = false;
  let channelWorkspaceGroups: readonly ChannelWorkspaceGroup[] | undefined;
  const channelWebhookEnvByWorkspace = new Map<
    string,
    Readonly<Record<string, string | undefined>>
  >();
  let channelWebhookConfigVersion = 0;
  let refreshChannelWebhookConfigs: (() => void) | undefined;
  let ensureChannelWorkerManager:
    | (() => Promise<ChannelWorkerManager>)
    | undefined;
  const getChannelWebhookConfigSources = (): ChannelWebhookConfigSource[] => {
    const app = runtimeApp ?? runtimeAppForCleanup;
    const registry = app?.locals?.['workspaceRegistry'] as
      | WorkspaceRegistry
      | undefined;
    return (channelWorkspaceGroups ?? []).map((group) => {
      const env =
        registry?.getByWorkspaceCwd(group.workspaceCwd)?.env.effectiveEnv ??
        channelWebhookEnvByWorkspace.get(group.workspaceCwd);
      return {
        workspaceCwd: group.workspaceCwd,
        ...(group.selection.mode === 'names'
          ? { channelNames: group.selection.names }
          : {}),
        ...(env ? { env } : {}),
      };
    });
  };
  const resolveChannelWebhookConfigSource = (
    channelName: string,
  ): ChannelWebhookConfigSource => {
    const source = getChannelWebhookConfigSources().find(
      (source) =>
        !source.channelNames || source.channelNames.includes(channelName),
    );
    if (source) return source;
    const env = channelWebhookEnvByWorkspace.get(boundWorkspace);
    return {
      workspaceCwd: boundWorkspace,
      ...(env ? { env } : {}),
    };
  };
  let closeServerAfterChannelWorkerStartupFailure = false;
  const getChannelWorkerSnapshot = (): ChannelWorkerSnapshot => {
    const live = channelWorkerManager?.primarySnapshot();
    if (live && live.state !== 'disabled') return live;
    const pendingSelection = backgroundChannelStarter?.activeSelection();
    if (pendingSelection) {
      const pending = buildPendingChannelWorkerSnapshot(
        pendingSelection,
        channelWorkspaceGroups,
        boundWorkspace,
      );
      if (pending) return pending;
    }
    return live ?? { enabled: false, state: 'disabled', channels: [] };
  };
  const getChannelWorkerSnapshots = (): ChannelWorkerGroupSnapshot[] => {
    const live = channelWorkerManager?.snapshots() ?? [];
    const pendingSelection = backgroundChannelStarter?.activeSelection();
    if (live.length > 0) {
      return pendingSelection
        ? projectPendingChannelWorkerSnapshots(live)
        : live;
    }
    if (pendingSelection) {
      const registry = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
        'workspaceRegistry'
      ] as WorkspaceRegistry | undefined;
      return buildPendingChannelWorkerSnapshots(
        pendingSelection,
        channelWorkspaceGroups,
        boundWorkspace,
        registry,
      );
    }
    return [];
  };
  const getChannelWorkerControl = (): ChannelWorkerControlState => {
    const pendingSelection = backgroundChannelStarter?.activeSelection();
    if (channelWorkerManager) {
      const state = channelWorkerManager.state();
      if (state.transition === 'starting' && pendingSelection) {
        return { ...state, workers: getChannelWorkerSnapshots() };
      }
      return state;
    }
    if (pendingSelection) {
      return buildPendingChannelWorkerControl(
        pendingSelection,
        getChannelWorkerSnapshots(),
      );
    }
    return { enabled: false, selection: null, transition: 'idle', workers: [] };
  };
  const daemonDrainingError = () =>
    Object.assign(new Error('Daemon is shutting down.'), {
      code: 'daemon_draining',
    });
  const setChannelWorkerSelection = async (
    selection: ServeChannelSelection,
  ): Promise<ChannelWorkerSetResult> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager = await ensureChannelWorkerManager?.();
    if (!manager) throw new Error('Channel worker manager is unavailable.');
    if (channelControlDraining) {
      await manager.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    const result = await manager.setSelection(selection);
    // Cleared after the commit, not before: a selection that fails leaves
    // hosting exactly as stopped as it was.
    channelHostingStoppedByOperator = false;
    channelHostingDeclinedByConflict = false;
    // The operator chose the whole selection; what the restores did before it
    // is no longer the state anyone needs to act on.
    channelRestoreFailures.clearAll();
    return result;
  };
  // The same entry checks as `setChannelWorkerSelection` plus the boot-conflict
  // gate, for a change that adds names instead of replacing the selection: the
  // manager computes the delta inside its lane, and an operator's recorded stop
  // is honored there. The gate is deliberately NOT in `setChannelWorkerSelection`:
  // an explicit selection commit is the escape hatch that clears it.
  const addChannelsToSelection = async (
    names: readonly string[],
  ): Promise<void> => {
    if (channelControlDraining) throw daemonDrainingError();
    // Backstop, currently redundant: the sole caller (the registration hook)
    // already skips before its once-per-run mark while the decline stands, so
    // this branch is unreachable today. It is kept intentionally so a future
    // second caller cannot re-admit what boot refused; the hook's skip — not
    // this throw — is the enforcement point the tests pin.
    if (channelHostingDeclinedByConflict) {
      throw Object.assign(
        new Error(
          `Channel service hosting was declined at boot because another instance held the channel-service lease.${
            channelDeclineReason ? ` ${channelDeclineReason}` : ''
          } Commit an explicit channel selection or restart the daemon to host channels here.`,
        ),
        { code: 'channel_service_conflict' },
      );
    }
    const manager = await ensureChannelWorkerManager?.();
    if (!manager) throw new Error('Channel worker manager is unavailable.');
    if (channelControlDraining) {
      await manager.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    await manager.addChannels(names, {
      precondition: () => !channelHostingStoppedByOperator,
    });
  };
  const stopChannelWorker = async (): Promise<ChannelWorkerStopResult> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager =
      channelWorkerManager ?? (await channelWorkerManagerStarting);
    if (channelControlDraining) {
      await manager?.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    if (!manager) {
      return { changed: false, state: getChannelWorkerControl() };
    }
    const result = await manager.stopSelection();
    // Only a stop that stopped something is a decision to remember; an
    // idempotent `DELETE` against hosting that was never on is not.
    // Both lines read the same result: a stop that stopped nothing is not an
    // operator decision to remember, and not one that supersedes what the
    // restores reported either.
    if (result.changed) {
      channelHostingStoppedByOperator = true;
      channelRestoreFailures.clearAll();
    }
    return result;
  };
  const reloadChannelWorker = async (): Promise<ChannelWorkerSnapshot> => {
    if (channelControlDraining) throw daemonDrainingError();
    const manager =
      channelWorkerManager ?? (await channelWorkerManagerStarting);
    if (channelControlDraining) {
      await manager?.shutdown().catch(() => undefined);
      throw daemonDrainingError();
    }
    if (!manager) {
      return { enabled: false, state: 'disabled' as const, channels: [] };
    }
    try {
      return await manager.reload();
    } finally {
      writeChannelWorkerPidfile();
    }
  };
  // Rewrite the full worker list from the current group snapshots on every
  // ready/exit. A synchronous full rewrite (rather than a read-modify-write of
  // a single entry) keeps concurrent per-worker updates from losing each other.
  const isLiveWorker = (snapshot: ChannelWorkerGroupSnapshot): boolean =>
    snapshot.state === 'running' || snapshot.state === 'starting';
  let channelWorkerPidfileUsesWorkers = workspaceInputs.length > 1;
  const writeChannelWorkerPidfile = (): void => {
    if (runtimeStartupError !== undefined) return;
    if (!channelPidfileReserved || !channelServicePidfile) return;
    const snapshots = getChannelWorkerSnapshots();
    const workers: ServiceInfoWorker[] = snapshots.map((snapshot) => ({
      workspaceId: snapshot.workspaceId,
      workspaceCwd: snapshot.workspaceCwd,
      channels: snapshot.channels,
      // Drop a stale pid (worker exited/failed/stopped) so readers never signal
      // a dead process — mirrors the pre-4b clear-on-exit behavior.
      ...(isLiveWorker(snapshot) && snapshot.pid !== undefined
        ? { workerPid: snapshot.pid }
        : {}),
    }));
    const channels = [
      ...new Set(snapshots.flatMap((snapshot) => snapshot.channels)),
    ];
    const primary = snapshots.find((snapshot) => snapshot.primary);
    // Only surface the per-workspace worker list in multi-workspace mode; a
    // single-workspace daemon keeps the byte-identical channels/workerPid shape.
    if (workers.length > 1 || snapshots.some((snapshot) => !snapshot.primary)) {
      channelWorkerPidfileUsesWorkers = true;
    }
    const includeWorkers =
      channelWorkerPidfileUsesWorkers && workers.length > 0;
    try {
      channelServicePidfile.writeServeServiceInfo({
        channels,
        servePid: process.pid,
        ...(primary && isLiveWorker(primary) && primary.pid !== undefined
          ? { workerPid: primary.pid }
          : {}),
        ...(includeWorkers ? { workers } : {}),
      });
    } catch (err) {
      daemonLog.warn(
        `failed to write channel worker pidfile metadata: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  const handleBridge =
    deps.bridge ??
    createLazyBridgeProxy(
      () => bridgeRef,
      () => runtimeStartupError,
    );
  const shutdownBridges = new WeakSet<AcpSessionBridge>();
  const stoppedExtensionReconcilers = new WeakSet<Application>();
  const stoppedTrustPolicyMonitors = new WeakSet<Application>();
  const stopTrustPolicyMonitor = (app: Application | undefined): void => {
    if (!app || stoppedTrustPolicyMonitors.has(app)) return;
    stoppedTrustPolicyMonitors.add(app);
    const stop = app.locals?.['stopTrustPolicyMonitor'] as
      | (() => void)
      | undefined;
    try {
      stop?.();
    } catch (err) {
      daemonLog.warn(
        `trust policy monitor dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  const stopExtensionReconciler = (app: Application | undefined): void => {
    if (!app || stoppedExtensionReconcilers.has(app)) return;
    stoppedExtensionReconcilers.add(app);
    const stopExtensionGenerationReconciler = app.locals?.[
      'stopExtensionGenerationReconciler'
    ] as (() => void) | undefined;
    try {
      stopExtensionGenerationReconciler?.();
    } catch (err) {
      daemonLog.warn(
        `extension generation reconciler dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  const stopRuntimeAppProducers = async (
    app: Application | undefined,
  ): Promise<void> => {
    if (!app) return;
    const locals = app.locals as {
      stopMcpAppSandbox?: () => void;
      stopPreviewBridge?: () => void;
      stopScheduledTaskKeepalive?: () => void;
      stopWorkspaceGitState?: () => void;
      stopLiveCoordinator?: () => void;
      stopAgentHostRestore?: () => void;
      stopWebTerminalRegistry?: () => void;
      stopHostedMountHandbacks?: () => void;
      stopHostedWorkPoll?: () => void;
      stopMemoryImport?: () => void;
      stopSubscriptionAuth?: () => void;
      stopWeixinAuth?: () => void;
      stopDaemonHousekeeping?: () => void;
      subSessionStoppers?: Array<() => void | Promise<void>>;
    };
    const stopSafely = (name: string, stop: (() => void) | undefined) => {
      try {
        stop?.();
      } catch (err) {
        daemonLog.warn(
          `${name} dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };
    stopSafely('MCP App sandbox', locals.stopMcpAppSandbox);
    stopSafely('preview bridge', locals.stopPreviewBridge);
    stopSafely('scheduled-task keepalive', locals.stopScheduledTaskKeepalive);
    stopSafely('workspace git state', locals.stopWorkspaceGitState);
    stopSafely('Live Host coordinator', locals.stopLiveCoordinator);
    stopSafely('Agent Host reconnect', locals.stopAgentHostRestore);
    stopSafely('web terminal registry', locals.stopWebTerminalRegistry);
    stopSafely('Hosted mount handbacks', locals.stopHostedMountHandbacks);
    stopSafely('Hosted work poll', locals.stopHostedWorkPoll);
    stopSafely('memory import', locals.stopMemoryImport);
    stopSafely('Subscription authorization', locals.stopSubscriptionAuth);
    stopSafely('WeChat authorization', locals.stopWeixinAuth);
    stopSafely('daemon housekeeping', locals.stopDaemonHousekeeping);
    stopTrustPolicyMonitor(app);
    stopExtensionReconciler(app);
    await stopSubSessionLaunchers(locals.subSessionStoppers, (message) =>
      daemonLog.warn(message),
    );
  };
  const disposeRuntimeAppResources = createSingleFlightDisposer(
    (app: Application) => disposeRuntimeAppResourcesImpl(app),
  );
  const disposeRuntimeAppResourcesImpl = async (
    app: Application,
  ): Promise<void> => {
    await stopRuntimeAppProducers(app);

    // Cancel IdP polling before disposing transports that may share its HTTP
    // agents.
    const deviceFlowRegistry = getDeviceFlowRegistry(app);
    if (deviceFlowRegistry) {
      try {
        deviceFlowRegistry.dispose();
      } catch (err) {
        daemonLog.warn(
          `device-flow registry dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Queue Local Control teardown before disposing the ACP handle. The
    // serialized disable runs on the next microtask and wins before further IO;
    // ACP disposal below also removes the upgrade listeners while the daemon
    // mount is being torn down.
    // Contract: pairing teardown is fire-and-forget from the drain's point of
    // view. Both services' close() destroys tracked survivors (including
    // upgraded sockets closeAllConnections() cannot reach), so dispose settles
    // promptly even over a non-answering paired peer; awaiting it here would
    // let a future wedged dispose hang the whole drain, while process exit
    // remains the final backstop for any socket that outlives it.
    const remoteAccessService = app.locals?.['remoteAccessService'] as
      | RemoteAccessService
      | undefined;
    if (remoteAccessService) {
      void remoteAccessService.dispose().catch((error: unknown) => {
        daemonLog.warn(`Remote access dispose error: ${String(error)}`);
      });
    }

    const localControlService = app.locals?.['localControlService'] as
      | LocalControlService
      | undefined;
    if (localControlService) {
      void localControlService.dispose().catch((err: unknown) => {
        daemonLog.warn(
          `Local Control dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }

    const acpHandle = app.locals?.['acpHandle'] as AcpHttpHandle | undefined;
    if (acpHandle?.dispose) {
      try {
        acpHandle.dispose();
      } catch (err) {
        daemonLog.warn(
          `ACP handle dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    disposeRateLimiters([app], (err) => {
      daemonLog.warn(
        `rate limiter dispose error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
    disposeDaemonEventLoopMonitor();
    sharedSessionReaper?.dispose();
    sharedSessionReaper = undefined;
  };
  const getRuntimeBridgesForCleanup = (): AcpSessionBridge[] => {
    const appForCleanup = runtimeApp ?? runtimeAppForCleanup;
    const registry = appForCleanup?.locals?.['workspaceRegistry'] as
      | WorkspaceRegistry
      | undefined;
    const bridges = [
      ...(registry
        ? registry.listManaged().map((runtime) => runtime.bridge)
        : []),
      ...(bridgeRef ? [bridgeRef] : []),
      ...internalRuntimeBridgesForCleanup,
    ];
    return [...new Set(bridges)];
  };

  const readBootWorkspaceTrust = async (
    settingsRuntime: Awaited<ReturnType<typeof loadSettingsRuntimeModules>>,
    trustPolicy: typeof import('./support/config/daemon-trust-policy.js'),
  ) => {
    settingsRuntime.environment.preResolveHomeEnvOverrides();
    const bootTrustSnapshot = await trustPolicy.readDaemonTrustPolicySnapshot();
    const trustedWorkspace =
      deps.trustedWorkspace ??
      trustPolicy.evaluateDaemonWorkspaceTrust(
        bootTrustSnapshot,
        boundWorkspace,
      ).targetTrusted;
    return { bootTrustSnapshot, trustedWorkspace };
  };

  const getHostCapabilities = createHostCapabilitiesProbe();

  const runtimeReleases = new WeakMap<WorkspaceRuntime, () => void>();
  let buildingRuntime = false;
  let workerStopped: boolean | undefined = true;
  let hostDrainPending = false;
  const historyOwners = createRuntimeHistoryOwners({
    injectedBridge: deps.bridge,
    shutdownBridges,
    canRelease: () => !!workerStopped && !buildingRuntime && !hostDrainPending,
    getRuntimeBridgesForCleanup,
    clearBridgeRef: (bridge) => {
      if (bridgeRef === bridge) bridgeRef = undefined;
    },
    daemonLog,
  });
  const buildRuntime = async (): Promise<{
    app: Application;
    bridge: AcpSessionBridge | undefined;
  }> => {
    const [
      runtime,
      core,
      settingsRuntime,
      resolvedCliVersion,
      trustPolicy,
      workflowTrust,
      gitWorkspaceCloneAvailable,
    ] = await Promise.all([
      loadServeRuntimeModules({
        hostedHarness: opts.profile === 'hosted-harness',
      }),
      loadCoreRuntime(),
      loadSettingsRuntimeModules(),
      cliVersionPromise,
      import('./support/config/daemon-trust-policy.js'),
      import('./workflow-ancestor-trust.js'),
      getGitAvailability(),
    ]);
    const desktopProjectOptions = createDesktopProjectBridgeOptions(
      opts.requireAuth === true &&
        Boolean(token && workspaceRegistrationStore) &&
        !deps.managedLocalWeb &&
        !pinnedExecutionSandbox &&
        !remoteOAuthRuntime &&
        opts.profile !== 'hosted-harness' &&
        !opts.experimentalPairedEngines,
      opts.hostname,
      daemonRuntimeBaseEnv,
      () => app,
      () => runtimeApp,
    );
    getWorkspaceRuntimeCoordinatorIfSupported =
      runtime.getWorkspaceRuntimeCoordinatorIfSupported;
    flushTranscriptIndexWrites = runtime.flushPersistedTranscriptIndexWrites;
    const lowMemoryDaemon =
      opts.daemonMemoryBudget?.insufficientMemory === true ||
      (opts.daemonMemoryBudget !== undefined &&
        opts.daemonMemoryBudget.effectiveBudgetMb <= 1024);
    runtime.configureSessionTranscriptIndexCacheLimits({
      maxBytes: (lowMemoryDaemon ? 16 : 32) * 1024 * 1024,
      oversizedMaxBytes: (lowMemoryDaemon ? 32 : 64) * 1024 * 1024,
      persistedWriteDebounceMs: 5_000,
    });
    cliVersion = resolvedCliVersion;
    const { bootTrustSnapshot, trustedWorkspace } =
      await readBootWorkspaceTrust(settingsRuntime, trustPolicy);
    let latestTrustPolicySnapshot = bootTrustSnapshot;
    let publishedWorkflowTrustPolicy: WorkflowTrustPolicyPublication = {
      publication: 0,
      snapshot: bootTrustSnapshot,
    };
    const bootWorkflowTrustAdmission: WorkflowTrustAdmission = {
      publication: 0,
      snapshot: bootTrustSnapshot,
    };
    const workflowTrustAdmissions = new WeakMap<
      DaemonTrustPolicySnapshot,
      WorkflowTrustAdmission
    >();
    workflowTrustAdmissions.set(bootTrustSnapshot, bootWorkflowTrustAdmission);
    const readWorkflowTrustAdmission = async () => {
      const admission = await workflowTrust.readWorkflowTrustAdmission(
        trustPolicy.readDaemonTrustPolicySnapshot,
        () => publishedWorkflowTrustPolicy,
      );
      // Preserve the read's publication when reconciliation retries a build.
      workflowTrustAdmissions.set(admission.snapshot, admission);
      return admission;
    };
    const workflowTrustIdeScopeCwd = process.cwd();
    if (shouldPreheat && !trustedWorkspace) {
      shouldPreheat = false;
      startup.preheat.status = 'not_scheduled';
    }
    const workspaceTrustHotReloadAvailable =
      deps.trustedWorkspace === undefined &&
      deps.bridge === undefined &&
      deps.fsFactory === undefined;
    let managedScratchRoot: ManagedScratchRoot | undefined;
    try {
      // Root acceptance is fail-closed and happens only after every startup
      // workspace (including restored registrations) has been resolved.
      managedScratchRoot = prepareManagedScratchRoot(
        path.join(core.Storage.getGlobalQwenDir(), 'scratch-workspaces'),
        workspaceInputs.map((workspace) => workspace.cwd),
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: managed scratch workspaces are unavailable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    await branchWorktreeRecoveryTracker.drainAll();
    sharedSessionReaper?.dispose();
    const buildSharedSessionReaper = runtime.createSharedSessionReaper();
    sharedSessionReaper = buildSharedSessionReaper;
    let buildRuntimeGlobalLayersSnapshot:
      | ReturnType<SettingsRuntime['readGlobalSettingsLayersSnapshot']>
      | undefined;
    try {
      buildRuntimeGlobalLayersSnapshot =
        settingsRuntime.settings.readGlobalSettingsLayersSnapshot?.();
    } catch (err) {
      if (err instanceof InvalidExecutionSandboxConfigError) throw err;
    }
    let runtimeBootSettings:
      | ReturnType<SettingsRuntime['loadSettings']>
      | undefined;
    try {
      runtimeBootSettings = settingsRuntime.settings.loadSettings(
        boundWorkspace,
        {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trustedWorkspace,
          workspaceTrusted: trustedWorkspace,
          preserveInvalidWorkspaceSettings: true,
          ...(buildRuntimeGlobalLayersSnapshot !== undefined
            ? { globalLayersSnapshot: buildRuntimeGlobalLayersSnapshot }
            : {}),
        },
      );
    } catch (err) {
      if (err instanceof InvalidExecutionSandboxConfigError) throw err;
      writeStderrLine(
        `qwen serve: could not read full settings for runtime startup ` +
          `(${err instanceof Error ? err.message : String(err)}); falling back to defaults.`,
      );
    }
    await sandbox.assertRuntime(
      runtimeBootSettings?.merged,
      'primary workspace runtime',
    );
    if (
      deps.trustedWorkspace === undefined &&
      runtimeBootSettings &&
      !trustedWorkspace
    ) {
      daemonLog.warn(
        'workspace file writes are disabled because the bound workspace is not trusted',
        { workspace: boundWorkspace },
      );
    }
    const runtimeEnvSnapshot = runtimeBootSettings
      ? buildExcludedRuntimeEnvironment(
          settingsRuntime.environment,
          runtimeBootSettings.merged,
          boundWorkspace,
          trustedWorkspace,
        )
      : {
          effectiveEnv: { ...daemonRuntimeBaseEnv },
          overlayKeys: Object.freeze([] as string[]),
          workspaceOverlayKeys: Object.freeze([] as string[]),
          envFilePaths: Object.freeze([] as string[]),
          envFileReadFailed: false,
          envFileReadFailures: Object.freeze([]),
        };
    const logRuntimeEnvFileReadFailures = (
      workspace: string,
      snapshot: {
        readonly envFileReadFailed: boolean;
        readonly envFileReadFailures?: ReadonlyArray<{
          readonly path: string;
          readonly error: string;
        }>;
      },
    ): void => {
      if (!snapshot.envFileReadFailed) return;
      const failedFiles = snapshot.envFileReadFailures ?? [];
      daemonLog.warn('one or more runtime env files could not be read', {
        workspace,
        ...(failedFiles.length > 0 ? { failedFiles } : {}),
      });
    };
    logRuntimeEnvFileReadFailures(boundWorkspace, runtimeEnvSnapshot);
    // The spawned session inherits these overlay values already present in its
    // env, so loadEnvironment's no-override rule cannot mark them.
    recordWorkspaceSourcedEnvKeys(runtimeEnvSnapshot.workspaceOverlayKeys);
    const bindRuntimeEffectiveEnv = (
      workspace: string,
      runtimeBaseDir: string,
      initialEnv: Readonly<NodeJS.ProcessEnv>,
    ) => {
      const memoryBaseKey = 'QWEN_CODE_MEMORY_BASE_DIR';
      const memoryBaseOverride = readEnvironmentVariable(
        initialEnv,
        memoryBaseKey,
      );
      const pinnedMemoryBase = memoryBaseOverride
        ? core.getMemoryBaseDir(
            runtimeBaseDir,
            { [memoryBaseKey]: memoryBaseOverride },
            workspace,
          )
        : memoryBaseOverride;
      const effectiveEnv: NodeJS.ProcessEnv = {};
      const replace = (nextEnv: Readonly<NodeJS.ProcessEnv>): void => {
        for (const key of Object.keys(effectiveEnv)) {
          delete effectiveEnv[key];
        }
        for (const [key, value] of Object.entries(nextEnv)) {
          const envKey = process.platform === 'win32' ? key.toUpperCase() : key;
          if (envKey !== memoryBaseKey) effectiveEnv[key] = value;
        }
        effectiveEnv['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
        if (pinnedMemoryBase !== undefined) {
          effectiveEnv[memoryBaseKey] = pinnedMemoryBase;
        }
        mcpProvenance.applyStagedReloadProvenance(effectiveEnv, nextEnv);
      };
      replace(initialEnv);
      return { effectiveEnv, replace };
    };
    const retainHistory = await historyOwners.loadRetainHistory();
    const primarySessionRuntimeBaseDir = resolveSessionRuntimeBaseDir(
      boundWorkspace,
      runtimeBootSettings?.merged.advanced?.runtimeOutputDir,
      runtimeEnvSnapshot.effectiveEnv,
    );
    const releasePrimaryHistoryOwner = retainHistory(
      primarySessionRuntimeBaseDir,
      boundWorkspace,
    );
    const {
      effectiveEnv: runtimeEffectiveEnv,
      replace: replaceRuntimeEffectiveEnv,
    } = bindRuntimeEffectiveEnv(
      boundWorkspace,
      primarySessionRuntimeBaseDir,
      runtimeEnvSnapshot.effectiveEnv,
    );
    mcpProvenance.applyWorkspaceMcpProvenance(
      runtimeEffectiveEnv,
      runtimeEnvSnapshot.workspaceOverlayKeys,
      runtimeBootSettings?.workspace?.settings?.env,
      trustedWorkspace,
    );
    const primaryRuntimeEnv: {
      mode: 'runtime-overlay';
      overlayKeys: string[];
      envFilePaths: string[];
      effectiveEnv: NodeJS.ProcessEnv;
      workflowsEnabledBySettings: boolean;
      envFileReadFailed: boolean;
      envFileReadFailures: Array<{ path: string; error: string }>;
      fallbackReason?: string;
    } = {
      mode: 'runtime-overlay' as const,
      overlayKeys: [...runtimeEnvSnapshot.overlayKeys],
      effectiveEnv: runtimeEffectiveEnv,
      workflowsEnabledBySettings:
        runtimeBootSettings?.merged.tools?.workflowsEnabled === true,
      envFilePaths: [...runtimeEnvSnapshot.envFilePaths],
      envFileReadFailed: runtimeEnvSnapshot.envFileReadFailed,
      envFileReadFailures: [...runtimeEnvSnapshot.envFileReadFailures],
    };
    const daemonWorkspaceHash = core.hashDaemonWorkspace(boundWorkspace);
    const telemetryEnv = process.env;
    let daemonTelemetrySettings: TelemetrySettings;
    try {
      daemonTelemetrySettings = await core.resolveTelemetrySettings({
        env: telemetryEnv,
        settings: runtimeBootSettings?.merged.telemetry,
      });
    } catch (err) {
      if (err instanceof core.FatalConfigError) {
        throw new core.FatalConfigError(
          `Invalid telemetry configuration: ${err.message}.`,
        );
      }
      throw err;
    }
    // Must settle before initializeDaemonMetrics(): metrics.getMeter() caches
    // a noop meter permanently if called before the SDK registers the global
    // MeterProvider. This runs in the deferred runtime load, off the fast path.
    const localSessionTraceDir = resolveDaemonLocalSessionTraceDir(
      opts.profile,
      telemetryEnv,
    );
    await core.initializeTelemetry(
      createDaemonTelemetryRuntimeConfig(
        daemonTelemetrySettings,
        resolvedCliVersion,
        `daemon:${process.pid}`,
        {
          otlpEndpoint: core.DEFAULT_OTLP_ENDPOINT,
          telemetryTarget: core.DEFAULT_TELEMETRY_TARGET,
          localSessionTraceDir,
        },
      ),
    );
    installStderrTraceDecorator();
    core.initializeDaemonMetrics();
    const inFlightTracker = new DaemonInFlightTracker();
    daemonEventLoopMonitor?.dispose();
    daemonEventLoopMonitor = core.startEventLoopLagMonitor({
      onNewMaxStall: (maxMs) =>
        daemonLog.warn(
          'daemon event loop stall detected',
          inFlightTracker.stallLogContext(maxMs),
        ),
    });
    const currentDaemonEventLoopMonitor = daemonEventLoopMonitor;
    core.registerDaemonEventLoopLagGauge(() =>
      currentDaemonEventLoopMonitor.snapshot(),
    );
    // Daemon Status metrics ring (time-series charts). Bounded so ~15 min of
    // per-interval history survives dialog close / page reload — the point of
    // doing this in the daemon rather than accumulating in the browser. Fed from
    // the telemetry middleware (request rate/latency), the bridge telemetry
    // hooks (queue-wait/duration, token burn, LLM round-trip), the pipe recorder
    // (IPC bytes), and the sampler's gauge reads (CPU / memory / connections /
    // pending prompts / event-loop lag). Declared before `recordPipeMessage` so
    // that recorder can fold pipe bytes straight in.
    const metricsRing = new DaemonMetricsRing({
      capacity: DAEMON_METRICS_CAPACITY,
    });
    if (activeModelRouteHealthTracker) {
      await activeModelRouteHealthTracker
        .flushBaseline()
        .catch(() => undefined);
      activeModelRouteHealthTracker.dispose();
    }
    const modelRouteHealthTracker = new ModelRouteHealthTracker({
      baselineStorePath: defaultModelRouteHealthBaselinePath(
        core.Storage.getGlobalQwenDir(),
      ),
    });
    activeModelRouteHealthTracker = modelRouteHealthTracker;
    const { pipeStats, promptQueueWaitStats } = createDaemonPerfCounters();
    const recordPipeMessage = (
      direction: keyof DaemonPerfSnapshot['pipe'],
      bytes: number,
    ): void => {
      const stats = pipeStats[direction];
      stats.count += 1;
      stats.totalBytes += bytes;
      stats.maxBytes = Math.max(stats.maxBytes, bytes);
      core.recordDaemonPipeMessage(direction, bytes);
      metricsRing.recordPipe(direction, bytes);
    };
    const observeLargePipeFrame = createLargePipeFrameObserver({
      daemonLog,
      emitTelemetryLog: core.emitDaemonLog,
    });
    // Saturation now backpressures the agent pipe for a bounded grace
    // window instead of tearing the channel down immediately (#10162).
    // Warn at episode start so field diagnosis doesn't begin at the
    // `channel exited` breadcrumb.
    // `callHook` in ndJsonStream already isolates hook throws from the
    // transport, so this needs no guard of its own.
    const warnAcpQueueSaturated = (info: NdJsonQueueSaturationInfo): void => {
      daemonLog.warn('ACP NDJSON decoded queue saturated', {
        requiredBytes: info.requiredBytes,
        availableBytes: info.availableBytes,
        maxQueuedMessages: info.maxQueuedMessages,
        maxQueuedBytes: info.maxQueuedBytes,
        queueSaturationGraceMs: info.graceMs,
      });
    };
    const recordPromptQueueWait = (durationMs: number): void => {
      promptQueueWaitStats.count += 1;
      promptQueueWaitStats.totalMs += durationMs;
      promptQueueWaitStats.maxMs = Math.max(
        promptQueueWaitStats.maxMs,
        durationMs,
      );
      promptQueueWaitStats.lastMs = durationMs;
      core.recordDaemonPromptQueueWait(durationMs);
    };
    const createRuntimeBridgeTelemetry = (workspaceHash: string) => {
      const telemetry = core.createDaemonBridgeTelemetry();
      telemetry.metrics = {
        sessionLifecycle(action) {
          core.recordDaemonSessionLifecycle(action);
          core.emitDaemonLog(
            `Session ${action}.`,
            {
              'qwen-code.workspace.hash': workspaceHash,
            },
            {
              eventName: `qwen-code.daemon.session.${action}`,
            },
          );
        },
        channelLifecycle(action, expected) {
          core.recordDaemonChannelLifecycle(action, expected);
          core.emitDaemonLog(
            action === 'spawn'
              ? 'ACP channel spawned.'
              : `ACP channel exited (expected=${expected ?? true}).`,
            {
              ...(action === 'exit'
                ? { 'qwen-code.daemon.channel.expected': expected ?? true }
                : {}),
            },
            {
              eventName: `qwen-code.daemon.channel.${action}`,
              ...(expected === false && action === 'exit'
                ? { severityNumber: 13 }
                : {}),
            },
          );
        },
        promptQueueWait(durationMs) {
          recordPromptQueueWait(durationMs);
          metricsRing.recordPromptQueueWait(durationMs);
        },
        promptDuration(durationMs) {
          core.recordDaemonPromptDuration(durationMs);
          metricsRing.recordPromptDuration(durationMs);
        },
        cancelled: core.recordDaemonCancel,
        // Per-round model token usage + LLM round-trip time sniffed off
        // `agent_message_chunk._meta` (`usage` + `durationMs`) at the bridge's
        // single session/update fan-in. Increments (not cumulative), so the ring
        // sums tokens per window (token-burn chart) and pools the round-trip times
        // for the LLM-latency percentiles. `apiErrors` / `apiRetries` ride the
        // same frame (per-round increments, 0 when none) and window into the
        // model-API-health chart.
        tokenUsage(
          inputTokens,
          outputTokens,
          durationMs,
          apiErrors,
          apiRetries,
        ) {
          metricsRing.recordTokens(inputTokens, outputTokens);
          if (typeof durationMs === 'number') {
            metricsRing.recordLlmDuration(durationMs);
          }
          metricsRing.recordApiActivity(apiErrors ?? 0, apiRetries ?? 0);
        },
        modelRouteHealth(event) {
          modelRouteHealthTracker.recordLocalEvent(event);
        },
        turnTiming(summary) {
          metricsRing.recordTurnTiming(summary);
        },
      };
      return telemetry;
    };
    const daemonTelemetry = createRuntimeBridgeTelemetry(daemonWorkspaceHash);
    // Allocate the audit ring + publisher in the daemon host (here)
    // rather than inside the bridge factory, because the ring is the
    // seam for exposing `GET /workspace/permission/audit` in the future.
    const permissionAuditRing = new PermissionAuditRing();
    const permissionAuditPublisher = createPermissionAuditPublisher({
      ring: permissionAuditRing,
    });
    const customIgnoreFiles =
      runtimeBootSettings?.merged.context?.fileFiltering?.customIgnoreFiles;
    const boundWorkspaces = pinnedExecutionSandbox
      ? [boundWorkspace]
      : runtime.resolveBoundWorkspacesFromIdeEnv(
          boundWorkspace,
          undefined,
          (workspace: string, index: number) => {
            if (index === 0) return true;
            const trustedSecondary = trustPolicy.evaluateDaemonWorkspaceTrust(
              bootTrustSnapshot,
              workspace,
            ).targetTrusted;
            if (!trustedSecondary) {
              daemonLog.warn(
                'excluding untrusted secondary workspace root from file-system access',
                { workspace },
              );
            }
            return trustedSecondary;
          },
        );
    daemonLog.info('daemon workspace roots initialized', {
      primary: boundWorkspaces[0],
      secondary: boundWorkspaces.slice(1),
      ideEnvPresent: !!process.env['QWEN_CODE_IDE_WORKSPACE_PATH'],
    });
    core.warnIfNativeSessionScannerUnavailable(daemonLog);
    const primaryGenerationGuard = runtime.createWorkspaceGenerationGuard();
    const primaryTrustMaterialization = JSON.stringify({
      trusted: trustedWorkspace,
      boundWorkspaces: [...boundWorkspaces].sort(),
    });
    const sharedPathLocks = new PathMutexRegistry();
    const workspaceTrustOperationGate = new PathMutexRegistry();
    const runWorkspaceTrustOperation = <T>(operation: () => Promise<T>) =>
      workspaceTrustOperationGate.runExclusive('runtime-topology', operation);
    const idleReclaimerRef: { current?: IdleAcpReclaimer } = {};
    const processRegistry = new runtime.ProcessRegistry();
    managedProcessRegistry = processRegistry;
    // One policy for the whole daemon, beside the one registry it reads. Both
    // must be shared: a per-factory registry would report a concurrent count
    // of 1 on every spawn and hand each child the entire pool.
    // Not built for an injected bridge: `deps.bridge` brings its own channel
    // and never goes through the factory this policy rides on, so a policy
    // here would size nothing while `limits.memory.enforced` claimed
    // otherwise — a status field asserting enforcement that is not happening.
    const childHeapPolicy: ChildHeapPolicy | undefined =
      opts.daemonMemoryBudget && !deps.bridge
        ? (admissionPolicy ??
          createChildHeapPolicy({
            budget: opts.daemonMemoryBudget,
            mode: opts.childHeapMode ?? 'observe',
          }))
        : undefined;
    managedChildHeapPolicy = childHeapPolicy;
    const extraAcpArgs = acpChildExtraArgs(opts);
    managedStandbyPool?.killAllSync();
    // A relative user/system runtime dir resolves differently for standby
    // vs workspace claims (fingerprints never match), so skip pre-warming.
    // Only the pool consumes this settings probe; tolerate read failures.
    let configuredRuntimeDir: unknown;
    if (shouldPreheat) {
      try {
        configuredRuntimeDir = settingsRuntime.settings.loadSettings(
          boundWorkspace,
          {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: true,
            workspaceTrusted: false,
          },
        ).merged.advanced?.runtimeOutputDir;
      } catch (err) {
        if (err instanceof InvalidExecutionSandboxConfigError) throw err;
        writeStderrLine(
          `qwen serve: user-scope runtime dir unreadable (${err instanceof Error ? err.message : String(err)}); pre-warming uses the default.`,
        );
        configuredRuntimeDir = undefined;
      }
    }
    const pendingDirectBinds = new Map<string, PendingDirectBindRequest>();
    let standbyBindStateRef: StandbyBindStateReader | undefined;
    let hasLiveBoundChildRef: () => boolean = () => false;
    const standbyPool = runtime.createServeAcpStandbyPool({
      enabled:
        (shouldPreheat || opts.standbyOnly === true) && !pinnedExecutionSandbox,
      standbyOnly: opts.standbyOnly === true,
      ...(opts.standbyPoolSize !== undefined
        ? { standbyPoolSize: opts.standbyPoolSize }
        : {}),
      ...(opts.standbyReplenish !== undefined
        ? { standbyReplenish: opts.standbyReplenish }
        : {}),
      hasLiveBoundChild: () => hasLiveBoundChildRef(),
      configuredRuntimeOutputDir: configuredRuntimeDir,
      env: daemonRuntimeBaseEnv,
      resolveEnv: (dir) =>
        createRuntimeEnvMetadata(
          dir,
          settingsRuntime.settings.loadSettings(dir, {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: true,
            workspaceTrusted: false,
          }),
          false,
        ).effectiveEnv,
      childEnvOverrides,
      processRegistry,
      childHeapPolicy,
      pipeLimits: runtime.daemonAcpNdJsonLimits,
      extraArgs: extraAcpArgs,
      onDiagnosticLine: diagnosticSink,
    });
    managedStandbyPool = standbyPool;
    const fsFactory = runtime.resolveBridgeFsFactory({
      // Secondary roots share a write-capable factory only after their own
      // folder trust check passes; untrusted secondary roots stay outside.
      boundWorkspaces,
      injected: deps.fsFactory,
      trusted: trustedWorkspace,
      emit: deps.fsAuditEmit,
      pathLocks: sharedPathLocks,
      generationGuard: primaryGenerationGuard,
      ...(customIgnoreFiles !== undefined ? { customIgnoreFiles } : {}),
    });
    const routeFsFactory = runtime.resolveBridgeFsFactory({
      // REST routes still return primary-relative paths, so keep their
      // filesystem boundary primary-only until responses carry root IDs.
      boundWorkspaces: [boundWorkspace],
      trusted: trustedWorkspace,
      emit: deps.fsAuditEmit,
      pathLocks: sharedPathLocks,
      generationGuard: primaryGenerationGuard,
      ...(customIgnoreFiles !== undefined ? { customIgnoreFiles } : {}),
    });
    const makeChannelFactoryOptions = (
      workspaceHash: string,
      sourceEnv: NodeJS.ProcessEnv,
    ): NonNullable<
      Parameters<typeof runtime.createSpawnChannelFactory>[0]
    > => ({
      processRegistry,
      childHeapPolicy,
      reclaimIdleChild: async (signal) => {
        await idleReclaimerRef.current?.(workspaceHash, signal);
      },
      pipeLimits: runtime.daemonAcpNdJsonLimits,
      sourceEnv,
      onDiagnosticLine: diagnosticSink,
      pipeHooks: {
        onMessageSent: (bytes) => recordPipeMessage('outbound', bytes),
        onMessageReceived: (bytes) => recordPipeMessage('inbound', bytes),
        onMessageObserved: ({ direction, bytes, message }) =>
          observeLargePipeFrame({
            direction: daemonPipeDirection(direction),
            bytes,
            message,
          }),
        onQueueSaturated: warnAcpQueueSaturated,
      },
      ...(standbyPool
        ? {
            standbyPool,
            consumeDirectBindRequest: (workspaceCwd: string) => {
              const pending = pendingDirectBinds.get(workspaceCwd);
              if (pending) {
                pendingDirectBinds.delete(workspaceCwd);
              }
              return pending;
            },
          }
        : {}),
      ...(extraAcpArgs ? { extraArgs: extraAcpArgs } : {}),
    });
    const wrapPrimaryChannelFactory = (
      inner: ChannelFactory,
      primaryWorkspaceCwd: string,
      getExpectedRuntime?: () => WorkspaceRuntime | undefined,
    ): ChannelFactory => {
      if (opts.standbyOnly !== true) return inner;
      return async (workspaceCwd, overrides, signal, startup) => {
        const latch = standbyBindStateRef?.beginPrimarySpawnLatch(
          primaryWorkspaceCwd,
          getExpectedRuntime,
        );
        if (latch && startup) {
          startup.onStartupSettled = (outcome) => {
            if (outcome.ok) {
              latch.commit(outcome.channel.pid);
            } else {
              latch.rollback(outcome.error);
            }
          };
          return await inner(workspaceCwd, overrides, signal, startup);
        }
        try {
          const channel = await inner(workspaceCwd, overrides, signal, startup);
          latch?.commit(channel.pid);
          return channel;
        } catch (error) {
          latch?.rollback(error);
          throw error;
        }
      };
    };
    const channelFactoryOptions = makeChannelFactoryOptions(
      daemonWorkspaceHash,
      runtimeEffectiveEnv,
    );
    const primaryRef: { current?: WorkspaceRuntime } = {};
    const channelFactory = wrapPrimaryChannelFactory(
      guardServeSandboxChannelSpawns(
        runtime.createSpawnChannelFactory(channelFactoryOptions),
        pinnedExecutionSandbox,
      ),
      boundWorkspace,
      () => primaryRef.current,
    );
    const statusProvider = runtime.createDaemonStatusProvider({
      env: runtimeEffectiveEnv,
    });
    const workspaceModelPreferences =
      opts.profile !== 'hosted-harness' && !opts.experimentalPairedEngines;
    const workspaceProvidersStatusProvider =
      runtime.createWorkspaceProvidersStatusProvider({
        env: runtimeEffectiveEnv,
        workspaceTrusted: trustedWorkspace,
        workspaceModelPreferences,
      });
    const workspaceSkillsStatusProvider =
      runtime.createWorkspaceSkillsStatusProvider({
        workspaceTrusted: trustedWorkspace,
      });
    // Reverse tool channel (issue #5626, Phase 2). ONE sender registry shared
    // between the bridge (which answers the ACP child's `client_mcp/message`
    // ext-method via `clientMcpSender`) and the WS provider in `createServeApp`
    // (which registers a per-connection `ClientMcpRegistrar`'s sender on
    // `mcp_register`). Inert unless `opts.clientMcpOverWs` is on.
    const clientMcpSenderRegistry = new ClientMcpSenderRegistry();
    const resolvedMaxPerChild = resolvedServeMaxSessionsPerChild(opts);
    const attachBridgeOpts = {
      ...(resolvedMaxPerChild !== undefined
        ? {
            maxSessionsPerChild: resolvedMaxPerChild,
            shardMemoryHighWaterBytes: deriveShardRssHighWaterBytes(
              childHeapPolicy?.snapshot().perChildCeilingMb,
            ),
          }
        : {}),
      maxDetachedRetainedSessions: resolveMaxDetachedRetainedSessions(
        opts.maxDetachedRetainedSessions,
        {
          maxSessions: opts.maxSessions ?? DEFAULT_MAX_SESSIONS,
          adaptiveWhenUnset: true,
        },
      ),
      generatedUiRefreshCacheTtlMs:
        DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
    };
    const runtimeBridges: AcpSessionBridge[] = [];
    // Epoch sources are deliberately never evicted: a removed workspace
    // that is re-registered under the same cwd must continue from its
    // last epoch, otherwise clients holding the old epoch would observe
    // a regression.
    const runtimeEpochSources = new Map<
      string,
      { current(): number; allocate(): number }
    >();
    const runtimeEpochSourceFor = (workspaceCwd: string) => {
      let source = runtimeEpochSources.get(workspaceCwd);
      if (!source) {
        let epoch = 0;
        source = {
          current: () => epoch,
          allocate: () => ++epoch,
        };
        runtimeEpochSources.set(workspaceCwd, source);
      }
      return source;
    };
    let mcpAuthenticationActive = false;
    const acquireMcpAuthentication = () => {
      if (mcpAuthenticationActive) return undefined;
      mcpAuthenticationActive = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        mcpAuthenticationActive = false;
      };
    };
    // Retire any prior monitor before building a new one so a runtime
    // rebuild (buildRuntime re-entry) can't leak the old interval +
    // histogram — symmetric with the metrics sampler below.
    loadAdmissionMonitor?.dispose();
    // An injected bridge never receives freshSessionAdmission, so a monitor
    // there would report enabled:true for a gate that never runs.
    loadAdmissionMonitor =
      opts.loadAdmission !== false && deps.bridge === undefined
        ? runtime.createLoadAdmissionMonitor()
        : undefined;
    const totalSessionAdmission = runtime.createTotalSessionAdmissionController(
      {
        maxTotalSessions: opts.maxTotalSessions,
        getBridges: () =>
          runtimeBridges.length > 0
            ? runtimeBridges
            : bridgeRef
              ? [bridgeRef]
              : [],
        ...(loadAdmissionMonitor
          ? { loadAdmission: loadAdmissionMonitor }
          : {}),
      },
    );
    const sessionOwnerIndex = runtime.createWorkspaceSessionOwnerIndex();
    const workspaceRegistryForPersistence: {
      current: WorkspaceRegistry | undefined;
    } = { current: undefined };
    const createRuntimeWorkflowOwnerCheck =
      (
        workspaceCwd: string,
        getBridge: () => AcpSessionBridge | undefined,
        generationGuard: WorkspaceGenerationGuard,
      ) =>
      (sessionId: string): boolean => {
        const registry = workspaceRegistryForPersistence.current;
        if (!registry || generationGuard.closed) return false;
        const owner = registry.resolveLiveSessionOwner(sessionId);
        const entry = registry.getManagedEntryByWorkspaceCwd(workspaceCwd);
        return (
          owner.kind === 'found' &&
          owner.runtime.trusted &&
          owner.runtime.workspaceCwd === workspaceCwd &&
          owner.runtime.bridge === getBridge() &&
          entry?.state === 'active' &&
          entry.current?.runtime === owner.runtime &&
          entry.current.guard === generationGuard
        );
      };
    const createRuntimeWorkflowAncestorTrustHandler = (
      workspaceCwd: string,
      getBridge: () => AcpSessionBridge | undefined,
      generationGuard: WorkspaceGenerationGuard,
      admissionPolicy: WorkflowTrustAdmission,
    ) =>
      workflowTrust.createWorkflowAncestorTrustHandler({
        generationGuard,
        admissionPolicy,
        getPublished: () => publishedWorkflowTrustPolicy,
        ideScopeCwd: workflowTrustIdeScopeCwd,
        isCurrentOwner: createRuntimeWorkflowOwnerCheck(
          workspaceCwd,
          getBridge,
          generationGuard,
        ),
      });
    const isWorkspaceTrustedForPersistence = (workspace: string): boolean =>
      workspaceRegistryForPersistence.current?.getByWorkspaceCwd(workspace)
        ?.trusted ??
      (workspaceRegistryForPersistence.current === undefined &&
        workspace === boundWorkspace &&
        trustedWorkspace);
    const loadSettingsForPersistence = (
      workspace: string,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ) => {
      const trusted = isWorkspaceTrustedForPersistence(workspace);
      if (snapshotEnvironment !== undefined) {
        return settingsRuntime.settings.readSettingsSnapshot(workspace, {
          environment: snapshotEnvironment,
          workspaceTrusted: trusted,
        });
      }
      return settingsRuntime.settings.loadSettings(workspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: !trusted,
        workspaceTrusted: trusted,
      });
    };
    const resolveSkillToggleIdentities = async (
      workspace: string,
      skillNames: readonly string[],
    ) => {
      let skills: ServeWorkspaceSkillStatus[] | undefined;
      try {
        const workspaceRuntime =
          workspaceRegistryForPersistence.current?.getByWorkspaceCwd(workspace);
        const status =
          await workspaceRuntime?.workspaceService.getWorkspaceSkillsStatus(
            {
              route: 'skill settings persistence',
              workspaceCwd: workspace,
            },
            { requireFresh: true },
          );
        if (status?.initialized) skills = status.skills;
      } catch {
        // Preserve the legacy name heuristic when the catalog is unavailable.
      }
      const skillsByName = new Map(
        skills?.map((skill) => [skill.name.trim().toLowerCase(), skill]),
      );
      return skillNames.map((skillName) => {
        const skill = skillsByName.get(skillName.trim().toLowerCase());
        if (!skill) {
          const prefixEnd = skillName.indexOf(':');
          return {
            name: skillName,
            ...(prefixEnd > 0
              ? { authoredName: skillName.slice(prefixEnd + 1) }
              : {}),
          };
        }
        if (skill.level !== 'extension' || !skill.extensionName) {
          return { name: skillName };
        }
        return {
          name: skillName,
          authoredName: skillName.slice(skill.extensionName.length + 1),
        };
      });
    };
    const persistDisabledToolsFn = (
      workspace: string,
      toolName: string,
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ): Promise<void> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(workspace);
        const wsScope = fresh.forScope(WORKSPACE_SETTING_SCOPE).settings;
        const wsDisabled = wsScope.tools?.disabled;
        const current = Array.isArray(wsDisabled)
          ? wsDisabled.filter((v): v is string => typeof v === 'string')
          : [];
        const next = new Set(current);
        if (enabled) next.delete(toolName);
        else next.add(toolName);
        assertGenerationOpen?.();
        fresh.setValue(
          WORKSPACE_SETTING_SCOPE,
          'tools.disabled',
          [...next].sort(),
          assertGenerationOpen,
        );
      });
    const persistDisabledSkillsFn = (
      workspace: string,
      skillName: string,
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ) =>
      withSkillToggleOrder(workspace, async () => {
        // Resolving a catalog identity can block on ACP. Do it before taking
        // the settings write lock so an enable does not serialize every other
        // settings write for this workspace behind a cold read.
        const [skillIdentity] = enabled
          ? await resolveSkillToggleIdentities(workspace, [skillName])
          : [{ name: skillName }];
        return withSettingsLock(workspace, async () => {
          assertGenerationOpen?.();
          const {
            skillSettingStrings,
            skillToggleBlockForName,
            updateWorkspaceSkillSettingLists,
          } = await import('./support/config/skill-settings.js');
          const fresh = loadSettingsForPersistence(workspace);
          const workspaceDisabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'disabled',
          );
          const workspaceEnabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'enabled',
          );
          // A grant a standing entry still forbids is not a write: the picker
          // locks such rows, and a route that persists anyway reports an
          // enable the merged config still denies.
          if (enabled) {
            const block = skillToggleBlockForName(fresh, skillIdentity);
            if (block) {
              return { changed: false, disabled: workspaceDisabled, block };
            }
          }
          const next = updateWorkspaceSkillSettingLists(
            { disabled: workspaceDisabled, enabled: workspaceEnabled },
            skillName,
            enabled,
          );
          const settingsChanges: Array<{
            key: 'skills.disabled' | 'skills.enabled';
            value: string[] | undefined;
          }> = [];
          if (
            JSON.stringify(next.disabled) !== JSON.stringify(workspaceDisabled)
          ) {
            settingsChanges.push({
              key: 'skills.disabled',
              value: next.disabled.length > 0 ? next.disabled : undefined,
            });
          }
          if (
            JSON.stringify(next.enabled) !== JSON.stringify(workspaceEnabled)
          ) {
            settingsChanges.push({
              key: 'skills.enabled',
              value: next.enabled.length > 0 ? next.enabled : undefined,
            });
          }
          if (settingsChanges.length === 0) {
            return { changed: false, disabled: workspaceDisabled };
          }

          assertGenerationOpen?.();
          fresh.setValues(
            settingsChanges.map((change) => ({
              scope: WORKSPACE_SETTING_SCOPE,
              ...change,
            })),
            undefined,
            assertGenerationOpen,
          );
          return {
            changed: true,
            disabled: next.disabled,
            settingsChanges,
          };
        });
      });
    const persistDisabledSkillsBatchFn = (
      workspace: string,
      skillNames: readonly string[],
      enabled: boolean,
      assertGenerationOpen?: () => void,
    ): Promise<PersistDisabledSkillsBatchResult> =>
      withSkillToggleOrder(workspace, async () => {
        // Resolve catalog identities before the lock for the same reason as
        // the single toggle above.
        const skillIdentities = enabled
          ? await resolveSkillToggleIdentities(workspace, skillNames)
          : skillNames.map((name) => ({ name }));
        return withSettingsLock(workspace, async () => {
          assertGenerationOpen?.();
          const {
            skillSettingStrings,
            skillToggleBlockForName,
            updateWorkspaceSkillSettingLists,
          } = await import('./support/config/skill-settings.js');
          const fresh = loadSettingsForPersistence(workspace);
          const initialDisabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'disabled',
          );
          const initialEnabled = skillSettingStrings(
            fresh,
            WORKSPACE_SETTING_SCOPE,
            'enabled',
          );
          let next = { disabled: initialDisabled, enabled: initialEnabled };
          const outcomes: PersistDisabledSkillsBatchResult['outcomes'] =
            skillNames.map((skillName) => ({ skillName, changed: false }));
          let pending = skillNames.map((_, index) => index);

          for (let pass = 0; pass < skillNames.length; pass += 1) {
            const refused: number[] = [];
            let listChanged = false;
            for (const index of pending) {
              const skillName = skillNames[index];
              if (enabled) {
                const block = skillToggleBlockForName(
                  fresh,
                  skillIdentities[index],
                );
                if (
                  block &&
                  !(
                    block.scope === 'Workspace' &&
                    block.list === 'disabled' &&
                    !next.disabled.some(
                      (name) => name.trim().toLowerCase() === block.entry,
                    )
                  )
                ) {
                  refused.push(index);
                  continue;
                }
              }
              const updated = updateWorkspaceSkillSettingLists(
                next,
                skillName,
                enabled,
              );
              const changed =
                JSON.stringify(updated.disabled) !==
                  JSON.stringify(next.disabled) ||
                JSON.stringify(updated.enabled) !==
                  JSON.stringify(next.enabled);
              next = updated;
              outcomes[index] = { skillName, changed };
              listChanged ||= changed;
            }
            pending = refused;
            if (pending.length === 0 || !listChanged) break;
          }

          const settingsChanges: PersistDisabledSkillsBatchResult['settingsChanges'] =
            [];
          if (
            JSON.stringify(next.disabled) !== JSON.stringify(initialDisabled)
          ) {
            settingsChanges.push({
              key: 'skills.disabled',
              value: next.disabled.length > 0 ? next.disabled : undefined,
            });
          }
          if (JSON.stringify(next.enabled) !== JSON.stringify(initialEnabled)) {
            settingsChanges.push({
              key: 'skills.enabled',
              value: next.enabled.length > 0 ? next.enabled : undefined,
            });
          }
          if (settingsChanges.length > 0) {
            assertGenerationOpen?.();
            fresh.setValues(
              settingsChanges.map((change) => ({
                scope: WORKSPACE_SETTING_SCOPE,
                ...change,
              })),
              undefined,
              assertGenerationOpen,
            );
          }
          return { outcomes, settingsChanges };
        });
      });
    const persistUserSkillsActivationFn = (
      workspace: string,
      skillNames: readonly string[],
      activation: import('./support/config/skill-settings.js').UserSkillActivation,
      assertGenerationOpen?: () => void,
    ): Promise<PersistUserSkillsActivationResult> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const { updateUserSkillSettingLists } = await import(
          './support/config/skill-settings.js'
        );
        const { SettingScope } = settingsRuntime.settings;
        const fresh = loadSettingsForPersistence(workspace);
        const userSkills = fresh.user.originalSettings.skills;
        const asList = (value: unknown): string[] =>
          Array.isArray(value)
            ? value.filter((name): name is string => typeof name === 'string')
            : [];
        const initial = {
          disabled: asList(userSkills?.disabled),
          defaultDisabled: asList(userSkills?.defaultDisabled),
          enabled: asList(userSkills?.enabled),
        };
        let next = initial;
        const outcomes = skillNames.map((skillName) => {
          const updated = updateUserSkillSettingLists(
            next,
            skillName,
            activation,
          );
          const changed = JSON.stringify(updated) !== JSON.stringify(next);
          next = updated;
          return { skillName, changed };
        });
        const settingsChanges: PersistUserSkillsActivationResult['settingsChanges'] =
          [];
        for (const key of ['disabled', 'defaultDisabled', 'enabled'] as const) {
          if (JSON.stringify(next[key]) !== JSON.stringify(initial[key])) {
            settingsChanges.push({
              key: `skills.${key}`,
              value: next[key].length ? next[key] : undefined,
            });
          }
        }
        if (settingsChanges.length) {
          fresh.setValues(
            settingsChanges.map((change) => ({
              scope: SettingScope.User,
              ...change,
            })),
            undefined,
            assertGenerationOpen,
          );
        }
        return { outcomes, settingsChanges };
      });
    let daemonVoiceCacheVersion = 0;
    let getServerVoiceCacheVersion = () => 0;
    const bumpVoiceCacheVersion = () => {
      daemonVoiceCacheVersion += 1;
    };
    const getVoiceCacheVersion = () =>
      daemonVoiceCacheVersion + getServerVoiceCacheVersion();
    const persistSettingFn = (
      workspace: string,
      scope: SettingScope,
      key: string,
      value: unknown,
      assertGenerationOpen?: () => void,
      options?: { throwOnWriteFailure?: boolean },
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const generationKey =
          key === 'imageModel' || key === 'videoModel' ? key : undefined;
        const generationModelConfiguration = generationKey
          ? await import('./model-configuration.js')
          : undefined;
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(workspace);
        assertGenerationOpen?.();
        if (
          scope === WORKSPACE_SETTING_SCOPE &&
          key === 'general.outputLanguage'
        ) {
          const { persistWorkspaceOutputLanguage } = await import(
            './support/i18n/languageUtils.js'
          );
          assertGenerationOpen?.();
          persistWorkspaceOutputLanguage(workspace, value, () =>
            fresh.setValue(scope, key, value, assertGenerationOpen, {
              throwOnWriteFailure: true,
            }),
          );
        } else if (generationModelConfiguration && generationKey) {
          fresh.setValues(
            generationModelConfiguration.buildGenerationModelSettingsWrites(
              fresh,
              scope,
              value,
              generationKey,
            ),
            undefined,
            assertGenerationOpen,
          );
        } else {
          fresh.setValue(scope, key, value, assertGenerationOpen, options);
        }
        bumpVoiceCacheVersion();
        return fresh;
      });
    const persistSettingsFn = (
      workspace: string,
      requestedWrites: WorkspaceSettingsWrites,
      assertGenerationOpen?: () => void,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ): Promise<void> =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = loadSettingsForPersistence(
          workspace,
          snapshotEnvironment,
        );
        const writes =
          typeof requestedWrites === 'function'
            ? requestedWrites(fresh)
            : requestedWrites;
        const writesByScope = new Map<SettingScope, number>();
        for (const write of writes) {
          writesByScope.set(
            write.scope,
            (writesByScope.get(write.scope) ?? 0) + 1,
          );
        }
        const committedScopes = new Set<SettingScope>();
        let committed = 0;
        try {
          assertGenerationOpen?.();
          fresh.setValues(
            writes,
            (scope) => {
              committedScopes.add(scope);
              committed += writesByScope.get(scope) ?? 0;
            },
            assertGenerationOpen,
          );
        } catch (err) {
          const failedWrite =
            writes.find((write) => !committedScopes.has(write.scope)) ??
            writes[committed];
          const message = `persistSettings partial failure (workspace=${workspace}, committed=${committed}/${writes.length}, failedKey=${failedWrite?.key ?? '<unknown>'}, failedScope=${failedWrite?.scope ?? '<unknown>'}): ${
            err instanceof Error ? err.message : String(err)
          }`;
          if (snapshotEnvironment === undefined) {
            writeStderrLine(`qwen serve: ${message}`);
          }
          throw new runtime.WorkspaceSettingsPartialPersistError(
            message,
            writes.filter((write) => committedScopes.has(write.scope)),
            err,
          );
        } finally {
          if (committedScopes.size > 0) {
            bumpVoiceCacheVersion();
          }
        }
      });
    // `create_sub_session` tool: spawn a fresh top-level sub-session on request
    // from a child's agent turn and (for 'first-turn') return its result.
    // Dynamic-imported (not at module scope) so the serve fast-path bundle
    // closure check doesn't trace create-sub-session's transitive deps.
    const [
      { createSubSessionLauncher, createSubSessionWorkspaceIndex },
      scheduledTaskRoutes,
      { createAutofixWatchWiring },
      { createSubSessionWorktreeRestorerFactory },
    ] = await Promise.all([
      import('./create-sub-session.js'),
      import('./routes/scheduled-tasks.js'),
      import('./autofix-watch-wiring.js'),
      import('./server/session-restore.js'),
    ]);
    // Lets a session's sub-session run in another registered workspace.
    const subSessionWorkspaces = createSubSessionWorkspaceIndex(
      () => workspaceRegistryForPersistence.current,
    );
    const {
      getArchiveCoordinator: getSubSessionArchiveCoordinator,
      createRestorer: restorerFor,
    } = createSubSessionWorktreeRestorerFactory({
      getApp: () => runtimeApp ?? runtimeAppForCleanup,
      daemonLog,
    });
    const { sessionAttachmentsRoots } = await import(
      './session-attachments-root.js'
    );
    const watch = createAutofixWatchWiring({
      hostedHarness:
        optsIn.profile === 'hosted-harness' || Boolean(pinnedExecutionSandbox),
      runtimeBaseEnv: daemonRuntimeBaseEnv,
      getWorkspaceRegistry: () => workspaceRegistryForPersistence.current,
      getArchive: getSubSessionArchiveCoordinator,
    });
    const crossWorkspaceSessionReferences =
      opts.profile !== 'hosted-harness' && !pinnedExecutionSandbox;
    const bindSessionReference = (receiver: {
      current?: WorkspaceRuntime;
    }): BridgeOptions['onSessionReference'] => {
      if (!crossWorkspaceSessionReferences) return;
      return async (request) => {
        const registry = workspaceRegistryForPersistence.current;
        if (!registry || !receiver.current) return;
        const { readWorkspaceSessionReference } = await import(
          './workspace-session-reference.js'
        );
        return readWorkspaceSessionReference(
          registry,
          receiver.current,
          request,
        );
      };
    };
    const createCurrentSessionScheduledTaskHandler =
      (
        workspaceCwd: string,
        runtimeBaseDir: string,
        getBridge: () => AcpSessionBridge | undefined,
        assertGenerationOpen: () => void,
      ): CurrentSessionScheduledTaskCreateHandler =>
      async ({
        callerSessionId,
        cron,
        prompt,
        recurring,
        gate,
        assertCallerPromptActive,
      }) => {
        const targetBridge = getBridge();
        if (!targetBridge) {
          throw new Error(
            'Current-session scheduling is unavailable while the workspace runtime is starting.',
          );
        }
        const task =
          await scheduledTaskRoutes.createScheduledTaskWithExistingSession(
            {
              workspaceCwd,
              runtimeBaseDir,
              bridge: targetBridge,
              assertGenerationOpen,
              resolveLiveSessionOwner: (sessionId) =>
                workspaceRegistryForPersistence.current === undefined
                  ? { kind: 'unavailable' }
                  : workspaceRegistryForPersistence.current.resolveLiveSessionOwner(
                      sessionId,
                    ),
            },
            {
              sessionId: callerSessionId,
              cron,
              prompt,
              recurring,
              ...(gate !== undefined ? { gate } : {}),
            },
            { source: 'cron-tool', assertCallerPromptActive },
          );
        return { id: task.id, cron: task.cron, gate: task.gate ?? null };
      };
    // Late-binds the bridge (constructed just below) via `() => bridgeRef`. Only
    // wired on the daemon-created bridge — an injected `deps.bridge` (embed/test)
    // brings its own options.
    const subSessionLauncher = createSubSessionLauncher({
      modelPolicyEnv: readSshWorkspace(boundWorkspace)
        ? undefined
        : runtimeEffectiveEnv,
      getBridge: () => bridgeRef,
      getArchiveCoordinator: getSubSessionArchiveCoordinator,
      restoreColdWorktreeSession: restorerFor(() => primaryRef.current),
      boundWorkspace,
      workspaceId: daemonWorkspaceHash,
      runtimeBaseDir: primarySessionRuntimeBaseDir,
      ...subSessionConcurrencyCapsFromSettings(
        runtimeBootSettings?.merged.serve ?? {},
      ),
      resolveWorkspace: subSessionWorkspaces.resolve,
      isTrusted: (bridge) =>
        subSessionWorkspaces.isTrusted(boundWorkspace, bridge),
      getWorktreeRoot: () =>
        loadOptionalWorkspaceWorktreeRoot(
          boundWorkspace,
          runtimeEffectiveEnv,
          trustedWorkspace,
        ),
      getDiskSpaceSnapshot: diskSpace.getSnapshot,
    });
    const attachmentsRoots = sessionAttachmentsRoots(
      boundWorkspace,
      primarySessionRuntimeBaseDir,
    );
    const createPersistApprovalMode =
      (
        guard: { assertOpen(): void },
        isTrusted: () => boolean,
      ): ((workspace: string, mode: string) => Promise<void>) =>
      (workspace, mode) =>
        withSettingsLock(workspace, async () => {
          guard.assertOpen();
          if (!isTrusted()) {
            throw new Error(
              'Cannot persist approval mode for an untrusted workspace.',
            );
          }
          const fresh = settingsRuntime.settings.loadSettings(workspace, {
            skipLoadEnvironment: true,
            workspaceTrusted: isTrusted(),
          });
          guard.assertOpen();
          fresh.setValue(
            WORKSPACE_SETTING_SCOPE,
            'tools.approvalMode',
            mode,
            () => guard.assertOpen(),
          );
        });
    const primaryPromptLedger = deps.bridge
      ? undefined
      : runtime.createPromptLedgerSink(
          boundWorkspace,
          primarySessionRuntimeBaseDir,
        );
    const bridge =
      deps.bridge ??
      runtime.createAcpSessionBridge({
        isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
          boundWorkspace,
          () => bridgeRef,
          primaryGenerationGuard,
        ),
        onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
          boundWorkspace,
          () => bridgeRef,
          primaryGenerationGuard,
          bootWorkflowTrustAdmission,
        ),
        artifactSnapshotRuntimeBaseDir: primarySessionRuntimeBaseDir,
        resolveWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            boundWorkspace,
            runtimeEffectiveEnv,
            trustedWorkspace,
          ),
        sessionAttachmentsRoot: attachmentsRoots.root,
        sessionAttachmentsFallbackRoot: attachmentsRoots.fallback,
        // Reverse tool channel: let `BridgeClient.extMethod` reach the WS
        // connection that hosts a named client MCP server (#5626).
        clientMcpSender: clientMcpSenderRegistry.lookup,
        onControlRpcOutcome: hostResources.recordAcpControlRpcOutcome,
        onCreateSubSession: subSessionLauncher.launch,
        onQuerySubSessions: subSessionLauncher.queryOutgoing,
        onResolveSubSessionWorkspace: subSessionLauncher.resolveDestination,
        onSessionReference: bindSessionReference(primaryRef),
        ...desktopProjectOptions(boundWorkspace, primaryGenerationGuard),
        onUpdateAutofixWatch: watch.bind(
          () => bridgeRef,
          primaryGenerationGuard,
        ),
        onCreateCurrentSessionScheduledTask:
          createCurrentSessionScheduledTaskHandler(
            boundWorkspace,
            primarySessionRuntimeBaseDir,
            () => bridgeRef,
            () => primaryGenerationGuard.assertOpen(),
          ),
        onChannelDelivery: createBoundChannelDeliveryHandler(
          boundWorkspace,
          () => channelWorkerManager,
          channelDeliveryAuthorizations,
          daemonLog,
          channelDeliveryDiagnosticRedaction,
          primarySessionRuntimeBaseDir,
        ),
        maxSessions: opts.maxSessions,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        freshSessionAdmission: totalSessionAdmission.admit,
        sessionLifecycle: (event) => {
          if (event.type === 'registered' && primaryGenerationGuard.closed) {
            return;
          }
          sessionOwnerIndex.handleBridgeSessionLifecycle(event);
        },
        ...(opts.maxPendingPromptsPerSession !== undefined
          ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
          : {}),
        ...(opts.eventRingSize !== undefined
          ? { eventRingSize: opts.eventRingSize }
          : {}),
        eventRingMaxBytes,
        ...(opts.compactedReplayMaxBytes !== undefined
          ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
          : {}),
        ...(opts.maxJournalEvents !== undefined
          ? { maxJournalEvents: opts.maxJournalEvents }
          : {}),
        ...(opts.maxJournalBytes !== undefined
          ? { maxJournalBytes: opts.maxJournalBytes }
          : {}),
        ...(journalGrowthPoolBytes !== undefined
          ? {
              journalGrowthPoolBytes,
              journalGrowthSessionLimits,
              registerJournalGrowthSessionLimits,
            }
          : {}),
        ...(opts.channelIdleTimeoutMs !== undefined
          ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
          : {}),
        ...(opts.initializeTimeoutMs !== undefined
          ? { initializeTimeoutMs: opts.initializeTimeoutMs }
          : {}),
        sessionRestoreTimeoutMs,
        sharedSessionReaper: buildSharedSessionReaper,
        ...(opts.sessionReapIntervalMs !== undefined
          ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
          : {}),
        ...(opts.sessionIdleTimeoutMs !== undefined
          ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
          : {}),
        sessionPromptSettledCloseGraceMs: sessionPromptSettledCloseGraceMs(
          opts.sessionPromptSettledCloseGraceMs,
        ),
        ...attachBridgeOpts,
        ...(opts.permissionResponseTimeoutMs !== undefined
          ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
          : {}),
        boundWorkspace,
        runtimeEpochSource: runtimeEpochSourceFor(boundWorkspace),
        acquireMcpAuthentication,
        // Prompt terminal ledger: persisted beside the transcript so a
        // restarted daemon can reconcile dangling prompts on cold load.
        promptLedger: primaryPromptLedger,
        sessionShellCommandEnabled,
        childEnvOverrides,
        ...(opts.experimentalPairedEngines
          ? {
              executionEngines: runtime.createPairedExecutionEngines({
                legacy: channelFactory,
                managed: runtime.createManagedExecutionEngine({
                  legacy: channelFactoryOptions,
                  host: {
                    workspaceCwd: boundWorkspace,
                    workspaceTrusted: trustedWorkspace,
                    environment: runtimeEffectiveEnv,
                    forwardedArgs: acpChildExtraArgs(opts) ?? [],
                    hasLiveMcpServers: () =>
                      bridgeRef?.hasRuntimeMcpServers() === true,
                  },
                }),
                runtimeBaseDir: primarySessionRuntimeBaseDir,
                getWorktreeRoot: () =>
                  loadOptionalWorkspaceWorktreeRoot(
                    boundWorkspace,
                    runtimeEffectiveEnv,
                    trustedWorkspace,
                  ),
              }),
            }
          : { channelFactory }),
        externalToolGuard: daemonToolGuardHandler,
        onDiagnosticLine: diagnosticSink,
        telemetry: daemonTelemetry,
        ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
        ...(permissionConsensusQuorum !== undefined
          ? { permissionConsensusQuorum }
          : {}),
        permissionAudit: permissionAuditPublisher,
        statusProvider,
        ...createSameHostBridgeOptions({
          workspaceCwd: boundWorkspace,
          fsFactory,
          allowSameHostToolWritesOutsideWorkspace:
            !pinnedExecutionSandbox && deps.fsFactory === undefined,
          blockDelegatedWrites: Boolean(pinnedExecutionSandbox),
          isWorkspaceTrusted: () => trustedWorkspace,
          sessionRuntimeBaseDir: primarySessionRuntimeBaseDir,
          daemonLog,
        }),
        persistApprovalMode: createPersistApprovalMode(
          primaryGenerationGuard,
          () => trustedWorkspace,
        ),
      });
    if (!deps.bridge) {
      runtime.bindBridgePromptLedger(bridge, primaryPromptLedger);
      bridgeRef = bridge;
      internalRuntimeBridgesForCleanup.push(bridge);
    }
    runtimeBridges.push(bridge);
    let invalidatePrimaryServeFeaturesCache = () => {};
    const reloadPrimaryDaemonEnv = (
      workspace: string,
      assertGenerationOpen?: () => void,
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = settingsRuntime.settings.loadSettings(workspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trustedWorkspace,
          workspaceTrusted: trustedWorkspace,
        });
        assertGenerationOpen?.();
        let refreshedRuntimeEnv: ReturnType<
          EnvironmentRuntime['buildRuntimeEnvironment']
        >;
        try {
          refreshedRuntimeEnv = buildExcludedRuntimeEnvironment(
            settingsRuntime.environment,
            fresh.merged,
            workspace,
            trustedWorkspace,
          );
        } catch (err) {
          const fallbackReason =
            err instanceof Error ? err.message : String(err);
          primaryRuntimeEnv.fallbackReason = fallbackReason;
          daemonLog.warn(
            'failed to rebuild runtime env snapshot before daemon env reload; preserving previous runtime env',
            {
              error: fallbackReason,
            },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
        mcpProvenance.stageReloadProvenance(refreshedRuntimeEnv, fresh);
        if (refreshedRuntimeEnv.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        const result = reloadExcludedEnvironment(
          settingsRuntime.settings,
          fresh.merged,
          workspace,
          trustedWorkspace,
          mcpProvenance.reloadOptionsFor(fresh),
        );
        if (result.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        replaceRuntimeEffectiveEnv(refreshedRuntimeEnv.effectiveEnv);
        primaryRuntimeEnv.workflowsEnabledBySettings =
          fresh.merged.tools?.workflowsEnabled === true;
        delete primaryRuntimeEnv.fallbackReason;
        primaryRuntimeEnv.envFileReadFailed =
          refreshedRuntimeEnv.envFileReadFailed;
        primaryRuntimeEnv.envFileReadFailures.splice(
          0,
          primaryRuntimeEnv.envFileReadFailures.length,
          ...refreshedRuntimeEnv.envFileReadFailures,
        );
        primaryRuntimeEnv.overlayKeys.splice(
          0,
          primaryRuntimeEnv.overlayKeys.length,
          ...refreshedRuntimeEnv.overlayKeys,
        );
        primaryRuntimeEnv.envFilePaths.splice(
          0,
          primaryRuntimeEnv.envFilePaths.length,
          ...refreshedRuntimeEnv.envFilePaths,
        );
        bumpVoiceCacheVersion();
        return {
          ...result,
          runtimeEnvironmentApplied: true,
        };
      });
    const workspaceService = runtime.createDaemonWorkspaceService({
      boundWorkspace,
      isWorkspaceTrusted: () => trustedWorkspace,
      assertGenerationOpen: () => primaryGenerationGuard.assertOpen(),
      contextFilename: contextFilenameForInit ?? 'QWEN.md',
      statusProvider,
      workspaceProvidersStatusProvider,
      workspaceModelPreferences,
      workspaceSkillsStatusProvider,
      skillInstallEnv: runtimeEffectiveEnv,
      voiceEnv: runtimeEffectiveEnv,
      isChannelLive: () =>
        bridge.isWorkspaceControlLive?.() ?? bridge.isChannelLive(),
      persistDisabledTools: persistDisabledToolsFn,
      persistDisabledSkills: persistDisabledSkillsFn,
      persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
      persistSetting: persistSettingFn,
      persistSettings: persistSettingsFn,
      getVoiceCacheVersion,
      preheatAcpChild: () => bridge.preheat(),
      reloadDaemonEnv: reloadPrimaryDaemonEnv,
      reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
        reloadRuntimeOverlaySnapshotForModelProviders(
          workspace,
          trustedWorkspace,
          { metadata: primaryRuntimeEnv, replace: replaceRuntimeEffectiveEnv },
          assertGenerationOpen,
        ),
      queryWorkspaceStatus: (method, idle, params) =>
        bridge.queryWorkspaceStatus(method, idle, params),
      invokeWorkspaceCommand: (method, ...args) =>
        bridge.invokeWorkspaceCommand(method, ...args),
      refreshExtensionsForAllSessions: (sessionIds) =>
        sessionIds === undefined
          ? bridge.refreshExtensionsForAllSessions()
          : bridge.refreshExtensionsForAllSessions(undefined, { sessionIds }),
      publishWorkspaceEvent: (event) => {
        if (
          event.type === 'settings_changed' ||
          event.type === 'settings_reloaded'
        ) {
          invalidatePrimaryServeFeaturesCache();
        }
        bridge.publishWorkspaceEvent(event);
      },
    });

    const workspaceRuntimes: WorkspaceRuntime[] = [
      {
        workspaceId: daemonWorkspaceHash,
        workspaceCwd: boundWorkspace,
        sessionRuntimeBaseDir: primarySessionRuntimeBaseDir,
        ...(workspaceInputs[0]?.displayName
          ? { displayName: workspaceInputs[0].displayName }
          : {}),
        primary: true,
        trusted: trustedWorkspace,
        crossWorkspaceSessionReferences:
          !deps.bridge && crossWorkspaceSessionReferences,
        removable: false,
        startup: true,
        registrationIds: workspaceInputs[0]?.registrationIds ?? [],
        env: primaryRuntimeEnv,
        bridge,
        workspaceService,
        routeFileSystemFactory: routeFsFactory,
        clientMcpSenderRegistry,
        generationGuard: primaryGenerationGuard,
        trustMaterialization: primaryTrustMaterialization,
      },
    ];
    primaryRef.current = workspaceRuntimes[0];
    runtimeReleases.set(workspaceRuntimes[0]!, releasePrimaryHistoryOwner);
    if (trustedWorkspace && opts.profile !== 'hosted-harness') {
      scheduleBranchWorktreeRecovery(
        boundWorkspace,
        workspaceRuntimes[0]!,
        bridge,
        primaryGenerationGuard,
      );
    }

    const createRuntimeEnvMetadata = (
      workspace: string,
      settings: ReturnType<SettingsRuntime['loadSettings']> | undefined,
      trusted: boolean,
    ): {
      metadata: {
        mode: 'runtime-overlay';
        overlayKeys: string[];
        envFilePaths: string[];
        effectiveEnv: NodeJS.ProcessEnv;
        workflowsEnabledBySettings: boolean;
        envFileReadFailed: boolean;
        envFileReadFailures: Array<{ path: string; error: string }>;
        fallbackReason?: string;
      };
      effectiveEnv: NodeJS.ProcessEnv;
      sessionRuntimeBaseDir: string;
      replace: (nextEnv: Readonly<NodeJS.ProcessEnv>) => void;
    } => {
      const snapshot = settings
        ? buildExcludedRuntimeEnvironment(
            settingsRuntime.environment,
            settings.merged,
            workspace,
            trusted,
          )
        : {
            effectiveEnv: { ...daemonRuntimeBaseEnv },
            overlayKeys: Object.freeze([] as string[]),
            workspaceOverlayKeys: Object.freeze([] as string[]),
            envFilePaths: Object.freeze([] as string[]),
            envFileReadFailed: false,
            envFileReadFailures: Object.freeze([]),
          };
      logRuntimeEnvFileReadFailures(workspace, snapshot);
      const sessionRuntimeBaseDir = resolveSessionRuntimeBaseDir(
        workspace,
        settings?.merged.advanced?.runtimeOutputDir,
        snapshot.effectiveEnv,
      );
      const { effectiveEnv, replace } = bindRuntimeEffectiveEnv(
        workspace,
        sessionRuntimeBaseDir,
        snapshot.effectiveEnv,
      );
      const metadata: {
        mode: 'runtime-overlay';
        overlayKeys: string[];
        envFilePaths: string[];
        effectiveEnv: NodeJS.ProcessEnv;
        workflowsEnabledBySettings: boolean;
        envFileReadFailed: boolean;
        envFileReadFailures: Array<{ path: string; error: string }>;
        fallbackReason?: string;
      } = {
        mode: 'runtime-overlay',
        overlayKeys: [...snapshot.overlayKeys],
        effectiveEnv,
        workflowsEnabledBySettings:
          settings?.merged.tools?.workflowsEnabled === true,
        envFilePaths: [...snapshot.envFilePaths],
        envFileReadFailed: snapshot.envFileReadFailed,
        envFileReadFailures: [...snapshot.envFileReadFailures],
      };
      mcpProvenance.applyWorkspaceMcpProvenance(
        effectiveEnv,
        snapshot.workspaceOverlayKeys,
        settings?.workspace?.settings?.env,
        trusted,
      );
      return {
        metadata,
        effectiveEnv,
        sessionRuntimeBaseDir,
        replace,
      };
    };

    const reloadRuntimeOverlaySnapshotForModelProviders = (
      workspace: string,
      trusted: boolean,
      env: Pick<
        ReturnType<typeof createRuntimeEnvMetadata>,
        'metadata' | 'replace'
      >,
      assertGenerationOpen?: () => void,
    ) =>
      withSettingsLock(workspace, async () => {
        assertGenerationOpen?.();
        const fresh = settingsRuntime.settings.loadSettings(workspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
        });
        assertGenerationOpen?.();
        let refreshedRuntimeEnv: ReturnType<
          EnvironmentRuntime['buildRuntimeEnvironment']
        >;
        try {
          refreshedRuntimeEnv = buildExcludedRuntimeEnvironment(
            settingsRuntime.environment,
            fresh.merged,
            workspace,
            trusted,
          );
        } catch (err) {
          env.metadata.fallbackReason =
            err instanceof Error ? err.message : String(err);
          daemonLog.warn(
            'failed to rebuild runtime overlay for model-provider reload; preserving previous runtime env',
            { workspace, error: env.metadata.fallbackReason },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
        mcpProvenance.stageReloadProvenance(refreshedRuntimeEnv, fresh);
        if (refreshedRuntimeEnv.envFileReadFailed) {
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
        assertGenerationOpen?.();
        try {
          env.replace(refreshedRuntimeEnv.effectiveEnv);
          env.metadata.envFileReadFailed =
            refreshedRuntimeEnv.envFileReadFailed;
          env.metadata.envFileReadFailures.splice(
            0,
            env.metadata.envFileReadFailures.length,
            ...refreshedRuntimeEnv.envFileReadFailures,
          );
          env.metadata.overlayKeys.splice(
            0,
            env.metadata.overlayKeys.length,
            ...refreshedRuntimeEnv.overlayKeys,
          );
          env.metadata.envFilePaths.splice(
            0,
            env.metadata.envFilePaths.length,
            ...refreshedRuntimeEnv.envFilePaths,
          );
          delete env.metadata.fallbackReason;
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: true,
          };
        } catch (err) {
          env.metadata.fallbackReason =
            err instanceof Error ? err.message : String(err);
          daemonLog.warn(
            'failed to apply runtime overlay for model-provider reload; preserving previous runtime env',
            { workspace, error: env.metadata.fallbackReason },
          );
          return {
            updatedKeys: [],
            removedKeys: [],
            runtimeEnvironmentApplied: false,
          };
        }
      });

    const readLiveConversationScheduledTasks = async () => {
      if (!fs.existsSync(liveConversationWorkspace.rootPath)) return [];
      const { canonicalRoot } = await liveConversationWorkspace.revalidate();
      let settings: ReturnType<SettingsRuntime['loadSettings']> | undefined;
      try {
        settings = settingsRuntime.settings.loadSettings(canonicalRoot, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: false,
          workspaceTrusted: true,
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: could not read full settings for Conversations ` +
            `(${err instanceof Error ? err.message : String(err)}); falling back to defaults.`,
        );
      }
      const env = createRuntimeEnvMetadata(canonicalRoot, settings, true);
      return core.Storage.runWithResolvedRuntimeBaseDir(
        env.sessionRuntimeBaseDir,
        () => core.readCronTasks(canonicalRoot),
      );
    };

    // Collects stop() callbacks from every per-workspace sub-session launcher
    // (primary + secondaries). Called during shutdown so no new sub-sessions
    // are admitted while bridges are being torn down.
    const subSessionStoppers: Array<() => void | Promise<void>> = [];
    const runtimeCleanupPromises = new WeakMap<
      WorkspaceRuntime,
      Promise<void>
    >();
    const removeArrayValue = <T>(values: T[], value: T): void => {
      const index = values.indexOf(value);
      if (index >= 0) values.splice(index, 1);
    };

    for (const workspaceInput of workspaceInputs.slice(1)) {
      const secondaryDecision = trustPolicy.evaluateDaemonWorkspaceTrust(
        bootTrustSnapshot,
        workspaceInput.cwd,
      );
      const secondaryTrusted = secondaryDecision.targetTrusted;
      let secondarySettings:
        | ReturnType<SettingsRuntime['loadSettings']>
        | undefined;
      try {
        secondarySettings = settingsRuntime.settings.loadSettings(
          workspaceInput.cwd,
          {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: !secondaryTrusted,
            workspaceTrusted: secondaryTrusted,
            ...(buildRuntimeGlobalLayersSnapshot !== undefined
              ? { globalLayersSnapshot: buildRuntimeGlobalLayersSnapshot }
              : {}),
          },
        );
      } catch (err) {
        if (err instanceof InvalidExecutionSandboxConfigError) throw err;
        writeStderrLine(
          `qwen serve: could not read full settings for secondary workspace ` +
            `${workspaceInput.cwd} (${err instanceof Error ? err.message : String(err)}); ` +
            `falling back to defaults.`,
        );
      }
      await sandbox.assertRuntime(
        secondarySettings?.merged,
        'secondary workspace runtime',
        true,
        buildRuntimeGlobalLayersSnapshot?.operatorSandboxSettings,
      );
      if (!secondaryTrusted) {
        daemonLog.warn('secondary workspace is not trusted', {
          workspace: workspaceInput.cwd,
          trustSettingsAvailable: secondarySettings !== undefined,
        });
      }
      const secondaryEnv = createRuntimeEnvMetadata(
        workspaceInput.cwd,
        secondarySettings,
        secondaryTrusted,
      );
      const releaseSecondaryHistoryOwner = retainHistory(
        secondaryEnv.sessionRuntimeBaseDir,
        workspaceInput.cwd,
      );
      const secondaryCustomIgnoreFiles =
        secondarySettings?.merged.context?.fileFiltering?.customIgnoreFiles;
      const secondaryContextFilename =
        extractContextFilename(secondarySettings?.merged.context?.fileName) ??
        contextFilenameForInit ??
        'QWEN.md';
      const secondaryWorkspaceHash = core.hashDaemonWorkspace(
        workspaceInput.cwd,
      );
      const secondaryGenerationGuard = runtime.createWorkspaceGenerationGuard();
      const secondaryStatusProvider = createLazyDaemonStatusProvider(() =>
        runtime.createDaemonStatusProvider({
          env: secondaryEnv.effectiveEnv,
        }),
      );
      const secondaryBridgeFsFactory = runtime.resolveBridgeFsFactory({
        boundWorkspaces: [workspaceInput.cwd],
        trusted: secondaryTrusted,
        emit: deps.fsAuditEmit,
        pathLocks: sharedPathLocks,
        generationGuard: secondaryGenerationGuard,
        ...(secondaryCustomIgnoreFiles !== undefined
          ? { customIgnoreFiles: secondaryCustomIgnoreFiles }
          : {}),
      });
      const secondaryChannelFactoryOptions = makeChannelFactoryOptions(
        secondaryWorkspaceHash,
        secondaryEnv.effectiveEnv,
      );
      const secondaryChannelFactory = guardServeSandboxChannelSpawns(
        runtime.createSpawnChannelFactory(secondaryChannelFactoryOptions),
        pinnedExecutionSandbox,
      );
      const secondaryClientMcpSenderRegistry = new ClientMcpSenderRegistry();
      // Wire sub-session support for the secondary workspace too — without
      // this, create_sub_session calls from sessions bound to a secondary
      // workspace hit methodNotFound.
      // eslint-disable-next-line prefer-const -- assigned once after bridge creation; `let` required because the launcher closure captures it before the assignment.
      let secondaryBridgeRef:
        | ReturnType<typeof runtime.createAcpSessionBridge>
        | undefined;
      const secondaryRef: { current?: WorkspaceRuntime } = {};
      const secondarySubSessionLauncher = createSubSessionLauncher({
        modelPolicyEnv: readSshWorkspace(workspaceInput.cwd)
          ? undefined
          : secondaryEnv.effectiveEnv,
        getBridge: () => secondaryBridgeRef,
        getArchiveCoordinator: getSubSessionArchiveCoordinator,
        restoreColdWorktreeSession: restorerFor(() => secondaryRef.current),
        boundWorkspace: workspaceInput.cwd,
        workspaceId: secondaryWorkspaceHash,
        runtimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        ...subSessionConcurrencyCapsFromSettings(
          secondarySettings?.merged.serve ?? {},
        ),
        resolveWorkspace: subSessionWorkspaces.resolve,
        isTrusted: (bridge) =>
          subSessionWorkspaces.isTrusted(workspaceInput.cwd, bridge),
        getWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            workspaceInput.cwd,
            secondaryEnv.effectiveEnv,
            secondaryTrusted,
          ),
        getDiskSpaceSnapshot: diskSpace.getSnapshot,
      });
      const secondaryAttachmentsRoots = sessionAttachmentsRoots(
        workspaceInput.cwd,
        secondaryEnv.sessionRuntimeBaseDir,
      );
      const secondaryPromptLedger = runtime.createPromptLedgerSink(
        workspaceInput.cwd,
        secondaryEnv.sessionRuntimeBaseDir,
      );
      const secondaryBridge = runtime.createAcpSessionBridge({
        isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
          workspaceInput.cwd,
          () => secondaryBridgeRef,
          secondaryGenerationGuard,
        ),
        onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
          workspaceInput.cwd,
          () => secondaryBridgeRef,
          secondaryGenerationGuard,
          bootWorkflowTrustAdmission,
        ),
        artifactSnapshotRuntimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        resolveWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(
            workspaceInput.cwd,
            secondaryEnv.effectiveEnv,
            secondaryTrusted,
          ),
        sessionAttachmentsRoot: secondaryAttachmentsRoots.root,
        sessionAttachmentsFallbackRoot: secondaryAttachmentsRoots.fallback,
        clientMcpSender: secondaryClientMcpSenderRegistry.lookup,
        onControlRpcOutcome: hostResources.recordAcpControlRpcOutcome,
        onCreateSubSession: secondarySubSessionLauncher.launch,
        onQuerySubSessions: secondarySubSessionLauncher.queryOutgoing,
        onResolveSubSessionWorkspace:
          secondarySubSessionLauncher.resolveDestination,
        onSessionReference: bindSessionReference(secondaryRef),
        ...desktopProjectOptions(workspaceInput.cwd, secondaryGenerationGuard),
        onUpdateAutofixWatch: watch.bind(
          () => secondaryBridgeRef,
          secondaryGenerationGuard,
        ),
        onCreateCurrentSessionScheduledTask:
          createCurrentSessionScheduledTaskHandler(
            workspaceInput.cwd,
            secondaryEnv.sessionRuntimeBaseDir,
            () => secondaryBridgeRef,
            () => secondaryGenerationGuard.assertOpen(),
          ),
        onChannelDelivery: createBoundChannelDeliveryHandler(
          workspaceInput.cwd,
          () => channelWorkerManager,
          channelDeliveryAuthorizations,
          daemonLog,
          channelDeliveryDiagnosticRedaction,
          secondaryEnv.sessionRuntimeBaseDir,
        ),
        maxSessions: opts.maxSessions,
        ...(opts.restoreAskUserQuestion === true
          ? { restoreAskUserQuestion: true }
          : {}),
        freshSessionAdmission: totalSessionAdmission.admit,
        sessionLifecycle: (event) => {
          if (event.type === 'registered' && secondaryGenerationGuard.closed) {
            return;
          }
          sessionOwnerIndex.handleBridgeSessionLifecycle(event);
        },
        ...(opts.maxPendingPromptsPerSession !== undefined
          ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
          : {}),
        ...(opts.eventRingSize !== undefined
          ? { eventRingSize: opts.eventRingSize }
          : {}),
        eventRingMaxBytes,
        ...(opts.compactedReplayMaxBytes !== undefined
          ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
          : {}),
        ...(opts.maxJournalEvents !== undefined
          ? { maxJournalEvents: opts.maxJournalEvents }
          : {}),
        ...(opts.maxJournalBytes !== undefined
          ? { maxJournalBytes: opts.maxJournalBytes }
          : {}),
        ...(journalGrowthPoolBytes !== undefined
          ? {
              journalGrowthPoolBytes,
              journalGrowthSessionLimits,
              registerJournalGrowthSessionLimits,
            }
          : {}),
        ...(opts.channelIdleTimeoutMs !== undefined
          ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
          : {}),
        ...(opts.initializeTimeoutMs !== undefined
          ? { initializeTimeoutMs: opts.initializeTimeoutMs }
          : {}),
        sessionRestoreTimeoutMs,
        sharedSessionReaper: buildSharedSessionReaper,
        ...(opts.sessionReapIntervalMs !== undefined
          ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
          : {}),
        ...(opts.sessionIdleTimeoutMs !== undefined
          ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
          : {}),
        sessionPromptSettledCloseGraceMs: sessionPromptSettledCloseGraceMs(
          opts.sessionPromptSettledCloseGraceMs,
        ),
        ...attachBridgeOpts,
        ...(opts.permissionResponseTimeoutMs !== undefined
          ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
          : {}),
        boundWorkspace: workspaceInput.cwd,
        runtimeEpochSource: runtimeEpochSourceFor(workspaceInput.cwd),
        acquireMcpAuthentication,
        promptLedger: secondaryPromptLedger,
        sessionShellCommandEnabled,
        childEnvOverrides,
        ...(opts.experimentalPairedEngines
          ? {
              executionEngines: runtime.createPairedExecutionEngines({
                legacy: secondaryChannelFactory,
                managed: runtime.createManagedExecutionEngine({
                  legacy: secondaryChannelFactoryOptions,
                  host: {
                    workspaceCwd: workspaceInput.cwd,
                    workspaceTrusted: secondaryTrusted,
                    environment: secondaryEnv.effectiveEnv,
                    forwardedArgs: acpChildExtraArgs(opts) ?? [],
                    hasLiveMcpServers: () =>
                      secondaryBridgeRef?.hasRuntimeMcpServers() === true,
                  },
                }),
                runtimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
                getWorktreeRoot: () =>
                  loadOptionalWorkspaceWorktreeRoot(
                    workspaceInput.cwd,
                    secondaryEnv.effectiveEnv,
                    secondaryTrusted,
                  ),
              }),
            }
          : { channelFactory: secondaryChannelFactory }),
        externalToolGuard: daemonToolGuardHandler,
        onDiagnosticLine: diagnosticSink,
        telemetry: createRuntimeBridgeTelemetry(secondaryWorkspaceHash),
        ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
        ...(permissionConsensusQuorum !== undefined
          ? {
              permissionConsensusQuorum,
            }
          : {}),
        permissionAudit: permissionAuditPublisher,
        statusProvider: secondaryStatusProvider,
        ...createSameHostBridgeOptions({
          workspaceCwd: workspaceInput.cwd,
          fsFactory: secondaryBridgeFsFactory,
          allowSameHostToolWritesOutsideWorkspace: !pinnedExecutionSandbox,
          blockDelegatedWrites: Boolean(pinnedExecutionSandbox),
          isWorkspaceTrusted: () => secondaryTrusted,
          sessionRuntimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
          daemonLog,
        }),
        persistApprovalMode: createPersistApprovalMode(
          secondaryGenerationGuard,
          () => secondaryTrusted,
        ),
      });
      runtime.bindBridgePromptLedger(secondaryBridge, secondaryPromptLedger);
      secondaryBridgeRef = secondaryBridge;
      runtimeBridges.push(secondaryBridge);
      internalRuntimeBridgesForCleanup.push(secondaryBridge);
      subSessionStoppers.push(secondarySubSessionLauncher.stop);
      const secondaryWorkspaceService = runtime.createDaemonWorkspaceService({
        boundWorkspace: workspaceInput.cwd,
        isWorkspaceTrusted: () => secondaryTrusted,
        assertGenerationOpen: () => secondaryGenerationGuard.assertOpen(),
        contextFilename: secondaryContextFilename,
        statusProvider: secondaryStatusProvider,
        workspaceModelPreferences,
        workspaceProvidersStatusProvider:
          createLazyWorkspaceProvidersStatusProvider(() =>
            runtime.createWorkspaceProvidersStatusProvider({
              env: secondaryEnv.effectiveEnv,
              workspaceTrusted: secondaryTrusted,
              workspaceModelPreferences,
            }),
          ),
        workspaceSkillsStatusProvider:
          createDeferredWorkspaceSkillsStatusProvider(() =>
            runtime.createWorkspaceSkillsStatusProvider({
              workspaceTrusted: secondaryTrusted,
            }),
          ),
        skillInstallEnv: secondaryEnv.effectiveEnv,
        voiceEnv: secondaryEnv.effectiveEnv,
        voiceSettingsScope: WORKSPACE_SETTING_SCOPE,
        isChannelLive: () =>
          secondaryBridge.isWorkspaceControlLive?.() ??
          secondaryBridge.isChannelLive(),
        preheatAcpChild: () => secondaryBridge.preheat(),
        persistDisabledTools: persistDisabledToolsFn,
        persistDisabledSkills: persistDisabledSkillsFn,
        persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
        persistSetting: persistSettingFn,
        persistSettings: persistSettingsFn,
        getVoiceCacheVersion,
        reloadDaemonEnv: (workspace, assertGenerationOpen) =>
          withSettingsLock(workspace, async () => {
            assertGenerationOpen?.();
            const fresh = settingsRuntime.settings.loadSettings(workspace, {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: !secondaryTrusted,
              workspaceTrusted: secondaryTrusted,
            });
            assertGenerationOpen?.();
            let runtimeEnvironmentApplied = false;
            let refreshedRuntimeEnv: ReturnType<
              EnvironmentRuntime['buildRuntimeEnvironment']
            >;
            try {
              refreshedRuntimeEnv = buildExcludedRuntimeEnvironment(
                settingsRuntime.environment,
                fresh.merged,
                workspace,
                secondaryTrusted,
              );
            } catch (err) {
              secondaryEnv.metadata.fallbackReason =
                err instanceof Error ? err.message : String(err);
              daemonLog.warn(
                'failed to rebuild secondary runtime env snapshot before daemon env reload; preserving previous runtime env',
                {
                  workspace,
                  error: secondaryEnv.metadata.fallbackReason,
                },
              );
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied,
              };
            }
            logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
            mcpProvenance.stageReloadProvenance(refreshedRuntimeEnv, fresh);
            if (refreshedRuntimeEnv.envFileReadFailed) {
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied: false,
              };
            }
            const result = reloadExcludedEnvironment(
              settingsRuntime.settings,
              fresh.merged,
              workspace,
              secondaryTrusted,
              mcpProvenance.reloadOptionsFor(fresh),
            );
            if (result.envFileReadFailed) {
              return {
                updatedKeys: [],
                removedKeys: [],
                runtimeEnvironmentApplied: false,
              };
            }
            try {
              secondaryEnv.replace(refreshedRuntimeEnv.effectiveEnv);
              secondaryEnv.metadata.workflowsEnabledBySettings =
                fresh.merged.tools?.workflowsEnabled === true;
              secondaryEnv.metadata.envFileReadFailed =
                refreshedRuntimeEnv.envFileReadFailed;
              secondaryEnv.metadata.envFileReadFailures.splice(
                0,
                secondaryEnv.metadata.envFileReadFailures.length,
                ...refreshedRuntimeEnv.envFileReadFailures,
              );
              secondaryEnv.metadata.overlayKeys.splice(
                0,
                secondaryEnv.metadata.overlayKeys.length,
                ...refreshedRuntimeEnv.overlayKeys,
              );
              secondaryEnv.metadata.envFilePaths.splice(
                0,
                secondaryEnv.metadata.envFilePaths.length,
                ...refreshedRuntimeEnv.envFilePaths,
              );
              delete secondaryEnv.metadata.fallbackReason;
              runtimeEnvironmentApplied = true;
              bumpVoiceCacheVersion();
              return { ...result, runtimeEnvironmentApplied };
            } catch (err) {
              secondaryEnv.metadata.fallbackReason =
                err instanceof Error ? err.message : String(err);
              daemonLog.warn(
                'failed to apply secondary runtime env snapshot after daemon env reload; preserving previous runtime env',
                {
                  workspace,
                  error: secondaryEnv.metadata.fallbackReason,
                },
              );
              return { ...result, runtimeEnvironmentApplied };
            }
          }),
        reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
          reloadRuntimeOverlaySnapshotForModelProviders(
            workspace,
            secondaryTrusted,
            secondaryEnv,
            assertGenerationOpen,
          ),
        queryWorkspaceStatus: (method, idle, params) =>
          secondaryBridge.queryWorkspaceStatus(method, idle, params),
        invokeWorkspaceCommand: (method, ...args) =>
          secondaryBridge.invokeWorkspaceCommand(method, ...args),
        refreshExtensionsForAllSessions: (sessionIds) =>
          sessionIds === undefined
            ? secondaryBridge.refreshExtensionsForAllSessions()
            : secondaryBridge.refreshExtensionsForAllSessions(undefined, {
                sessionIds,
              }),
        publishWorkspaceEvent: (event) =>
          secondaryBridge.publishWorkspaceEvent(event),
      });
      const secondaryRuntime: WorkspaceRuntime = {
        workspaceId: secondaryWorkspaceHash,
        workspaceCwd: workspaceInput.cwd,
        sessionRuntimeBaseDir: secondaryEnv.sessionRuntimeBaseDir,
        ...(workspaceInput.displayName
          ? { displayName: workspaceInput.displayName }
          : {}),
        primary: false,
        trusted: secondaryTrusted,
        crossWorkspaceSessionReferences,
        removable: workspaceInput.removable,
        startup: workspaceInput.startup,
        registrationIds: workspaceInput.registrationIds,
        env: secondaryEnv.metadata,
        bridge: secondaryBridge,
        workspaceService: secondaryWorkspaceService,
        routeFileSystemFactory: secondaryBridgeFsFactory,
        clientMcpSenderRegistry: secondaryClientMcpSenderRegistry,
        generationGuard: secondaryGenerationGuard,
        trustMaterialization: JSON.stringify({
          trusted: secondaryTrusted,
          boundWorkspaces: [workspaceInput.cwd],
        }),
      };
      secondaryRef.current = secondaryRuntime;
      runtimeReleases.set(secondaryRuntime, releaseSecondaryHistoryOwner);
      subSessionWorkspaces.register(
        secondaryRuntime,
        secondarySubSessionLauncher,
      );
      workspaceRuntimes.push(secondaryRuntime);
    }

    const workspaceRegistry: WorkspaceRegistry =
      runtime.createWorkspaceRegistry(workspaceRuntimes, {
        sessionOwnerIndex,
        scanUnindexedOwners: deps.bridge !== undefined,
      });
    hasLiveBoundChildRef = () =>
      processRegistry.committedProcessCount >
        (standbyPool?.standbyOwnedProcessCount ?? 0) ||
      standbyBindStateRef?.isBound() === true ||
      workspaceRegistry
        .listManaged()
        .some((entry) => entry.bridge.isChannelLive?.() === true);
    workspaceRegistryForPersistence.current = workspaceRegistry;
    diskRegistry = workspaceRegistry;
    subSessionWorkspaces.register(
      workspaceRegistry.primary,
      subSessionLauncher,
    );
    const { WorkspaceVoiceCoordinator } = await import(
      './voice/workspace-voice-coordinator.js'
    );
    const workspaceVoiceCoordinator = new WorkspaceVoiceCoordinator();

    core.registerDaemonGaugeCallbacks({
      sessionCount: () =>
        workspaceRegistry
          .listAll()
          .reduce((sum, item) => sum + item.bridge.sessionCount, 0),
      sseCount: () => runtime.getActiveSseCount(),
      heapUsed: () => process.memoryUsage().heapUsed,
    });

    // Start the metrics-ring sampler now that `bridge` exists: seal a bucket
    // every DAEMON_METRICS_SAMPLE_MS, reading memory / active sessions+prompts
    // and a window-scoped event-loop lag p99 (its own histogram, reset each
    // seal so the charted lag is per-interval, not the since-start average the
    // shared monitor reports). `unref()` so sampling never keeps the process
    // alive; torn down by `disposeDaemonEventLoopMonitor`.
    // Retire any prior sampler before building a new one so a runtime rebuild
    // (buildRuntime re-entry) can't leak the old interval + histogram —
    // symmetric with the `daemonEventLoopMonitor?.dispose()` above.
    daemonMetricsSampler?.dispose();
    const createdAppRef: { current?: Application } = {};
    const metricsLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    metricsLoopDelay.enable();
    // Delta state for the cumulative counters. CPU% = delta CPU-µs over delta
    // wall-ms, normalized by core count (same formula as memoryPressureMonitor);
    // clamped to [0,100] to absorb non-monotonic cpuUsage on some VMs and
    // CPU-bursting. Rate-limit rejects are diffed against the prior total.
    const cpuCoreCount = os.availableParallelism?.() ?? os.cpus().length ?? 1;
    let prevCpu = safeCpuUsage();
    let prevCpuAt = Date.now();
    // undefined until the first tick sets the baseline, so the first sealed
    // window reports 0 rejects instead of the entire since-start backlog as a
    // y-axis-flattening spike.
    let prevRateRejected: number | undefined;
    let lastIdleAcpSweepAt = -Infinity;
    const metricsSamplerTimer = setInterval(() => {
      const nowMs = Date.now();
      // Read the window lag BEFORE the try: a tick that throws is exactly when
      // the daemon is overloaded and lag is most diagnostic, so the catch path
      // must chart the real accumulated lag, not a misleading 0.
      const eventLoopLagP99Ms = metricsLoopDelay.percentile(99) / 1_000_000;
      try {
        const mem = process.memoryUsage();
        // Aggregate cached child resources once per tick across the deduplicated
        // process-holding set for tree pressure, reclamation, and metrics.
        // Connections + rate limiter live on `app` (the createServeApp const
        // just below); read via `createdAppRef.current` so an early tick
        // after a failed createServeApp cannot hit `app`'s temporal dead zone.
        const currentApp = createdAppRef.current;
        const managedRuntimes = dedupeManagedRuntimesByBridge(
          workspaceRegistry.listManaged(),
        );
        const child = aggregateManagedChildResources(managedRuntimes);
        let memoryPressureTriggered = false;
        if (opts.daemonMemoryBudget !== undefined) {
          memoryPressureTriggered = reclaimDetachedSessionsUnderMemoryPressure({
            memoryPressureMode: opts.memoryPressureMode,
            availableMemoryMb: opts.daemonMemoryBudget.availableMemoryMb,
            rssBytes: mem.rss,
            heapUsedBytes: mem.heapUsed,
            availableMemorySource:
              opts.daemonMemoryBudget.availableMemorySource,
            children: summarizeManagedChildMemory(managedRuntimes),
            runtimes: workspaceRegistry.listManaged(),
            onError: (workspaceId, error) => {
              daemonLog.warn('Detached session reclamation failed', {
                workspaceId,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          });
        }
        const sweepAfterMs = resolveIdleAcpReclaimAfterMs({
          configuredAfterMs: opts.idleAcpReclaimAfterMs,
          channelIdleTimeoutMs: opts.channelIdleTimeoutMs,
        });
        const idleSweeper = currentApp?.locals?.['sweepIdleAcp'] as
          | IdleAcpChannelSweeper
          | undefined;
        if (
          idleSweeper &&
          sweepAfterMs > 0 &&
          (memoryPressureTriggered || nowMs - lastIdleAcpSweepAt >= 30_000)
        ) {
          lastIdleAcpSweepAt = nowMs;
          void idleSweeper({
            minIdleMs: memoryPressureTriggered ? 0 : sweepAfterMs,
          }).catch((err) => {
            daemonLog.warn('Idle ACP channel sweep failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        // CPU%: computeCpuPercent returns 0 (and we leave the baseline
        // untouched) when cpuUsage() throws, so a transient failure can't turn
        // the next successful read's since-start total into one giant spike.
        const cpu = safeCpuUsage();
        const cpuPercent = computeCpuPercent(
          prevCpu,
          cpu,
          nowMs - prevCpuAt,
          cpuCoreCount,
        );
        if (cpu) {
          prevCpu = cpu;
          prevCpuAt = nowMs;
        }
        const acp = (
          currentApp?.locals?.['acpHandle'] as AcpHttpHandle | undefined
        )?.getSnapshot();
        const rejectedTotal = getRateLimitRejectedTotal([
          currentApp,
          bootstrapApp,
        ]);
        const rateLimitRejected =
          prevRateRejected === undefined
            ? 0
            : Math.max(0, rejectedTotal - prevRateRejected);
        prevRateRejected = rejectedTotal;
        // Only poll the child's resources when someone is watching: the
        // staleness guard already drops the reading to 0 when idle, so gating
        // avoids a 5s RPC round-trip (pipe + child CPU) for a chart nobody has
        // open.
        if (runtime.getActiveSseCount() > 0 || (acp?.wsStreams ?? 0) > 0) {
          // Refresh EVERY managed workspace, not just the primary: the caches
          // this warms feed both `runtime.memory.children` and this metrics
          // ring. No `isChannelLive` filter is needed — `refreshChildResource`
          // already no-ops without a live channel and is single-flight per
          // child.
          for (const managed of managedRuntimes) {
            // The shipped bridge's `refreshChildResource` never rejects: it
            // catches the RPC failure itself, keeps the last good cache, and
            // tees the reason to the serve debug log — which is why this
            // handler has never fired and why the fan-out cannot turn it into
            // 25 warnings a tick. It stays as a backstop rather than being
            // deleted, because the method is an optional interface member and
            // an `async` one, so any other implementation throwing before its
            // own try block would surface here as an unhandled rejection and
            // take the daemon down.
            //
            // Carrying the workspace matters for exactly that case: an
            // unattributable warning repeated across a 25-workspace fan-out is
            // the shape that is impossible to act on.
            void managed.bridge.refreshChildResource?.().catch((err) => {
              daemonLog.warn('ACP child resource refresh failed', {
                workspaceId: managed.workspaceId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }
        metricsRing.sample(nowMs, {
          cpuPercent,
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          activeSessions: workspaceRegistry
            .listAll()
            .reduce((sum, item) => sum + item.bridge.sessionCount, 0),
          activePrompts: workspaceRegistry
            .listAll()
            .reduce(
              (sum, item) => sum + (item.bridge.activePromptCount ?? 0),
              0,
            ),
          queuedPrompts: workspaceRegistry
            .listAll()
            .reduce(
              (sum, item) => sum + (item.bridge.pendingPromptTotal ?? 0),
              0,
            ),
          eventLoopLagP99Ms,
          sseConnections: runtime.getActiveSseCount(),
          wsConnections: acp?.wsStreams ?? 0,
          acpConnections: acp?.connectionCount ?? 0,
          rateLimitRejected,
          childCpuPercent: child.childCpuPercent,
          childRssBytes: child.childRssBytes,
        });
      } catch (err) {
        // A gauge getter threw (e.g. process.memoryUsage() in a restricted
        // container, or a bridge getter mid-teardown). Never let it surface as
        // an uncaughtException that takes down the daemon; seal a zeroed bucket
        // so the timeline stays contiguous rather than silently gapping.
        daemonLog.warn(
          `metrics sampler tick failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        try {
          metricsRing.sample(nowMs, {
            cpuPercent: 0,
            rssBytes: 0,
            heapUsedBytes: 0,
            activeSessions: 0,
            activePrompts: 0,
            queuedPrompts: 0,
            eventLoopLagP99Ms,
            sseConnections: 0,
            wsConnections: 0,
            acpConnections: 0,
            rateLimitRejected: 0,
            childCpuPercent: 0,
            childRssBytes: 0,
          });
        } catch {
          // The ring is pure data; a throw here is unexpected, but never let
          // the fallback path crash the timer either.
        }
      } finally {
        // Reset the window histogram AFTER sampling (or after a failed tick) so
        // a thrown tick can't permanently discard event-loop lag — which would
        // otherwise leave the chart reading a healthy 0ms while the daemon was
        // actually stalling.
        metricsLoopDelay.reset();
      }
    }, DAEMON_METRICS_SAMPLE_MS);
    metricsSamplerTimer.unref();
    daemonMetricsSampler = {
      dispose(): void {
        clearInterval(metricsSamplerTimer);
        metricsLoopDelay.disable();
      },
    };

    const restartForUpdate =
      deps.restartForUpdate ??
      (deps.updateRestartArgv
        ? await (async () => {
            const { closeDaemonForUpdateRestart, createDaemonUpdateRestarter } =
              await import('./daemon-update-restart.js');
            return createDaemonUpdateRestarter({
              argv: deps.updateRestartArgv!,
              env: {
                ...daemonRuntimeBaseEnv,
                QWEN_CONVERSATIONS_DIR: liveConversationWorkspace.rootPath,
              },
              token,
              externalToolGuardToken: optsIn.externalToolGuard?.token,
              managedRuntimeBrokerUrl: opts.managedRuntimeBrokerUrl,
              managedRuntimeBrokerToken: opts.managedRuntimeBrokerToken,
              processStartedAt:
                inheritedProcessStartedAt ?? startup.processStartedAt,
              getPort: () => actualPort,
              getStartupWorkspaces: getCurrentStartupWorkspaces,
              validateWorkspace: createRestartWorkspaceValidator(
                validateAndCanonicalizeWorkspaceInput,
                liveConversationWorkspace.rootPath,
              ),
              logWarning: writeStderrLine,
              close: () =>
                closeDaemonForUpdateRestart({
                  lifecycle: serveAppLifecycle,
                  deferCloseUntilDrain: () =>
                    hasPendingForgetClaimsForApp(
                      runtimeApp ?? runtimeAppForCleanup,
                    ),
                  hasBlockingShutdownState: () =>
                    channelWorkerManager?.state().enabled === true,
                  getCleanupTargets: () => [
                    managedProcessRegistry,
                    ...getRuntimeBridgesForCleanup(),
                  ],
                  logWarning: writeStderrLine,
                }),
            });
          })()
        : undefined);

    // Same lifecycle as the metrics sampler above: retire any prior timer
    // before building the new app (buildRuntime re-entry).
    sessionPrRefreshTimer?.dispose();

    // Factory for dynamically creating workspace runtimes (POST /workspaces).
    interface WorkspaceRuntimeBuildOptions {
      readonly provenance?: WorkspaceRuntimeProvenance;
      readonly trusted?: boolean;
      readonly snapshot?: DaemonTrustPolicySnapshot;
      readonly decision?: DaemonWorkspaceTrustDecision;
      readonly generationGuard?: WorkspaceGenerationGuard;
      readonly primary?: boolean;
      readonly removable?: boolean;
      readonly startup?: boolean;
      readonly displayName?: string;
      readonly registrationIds?: readonly string[];
      readonly boundWorkspaces?: readonly string[];
      readonly trustMaterialization?: string;
      readonly validationAttempt?: number;
    }
    const createDynamicWorkspaceRuntime = async (
      cwd: string,
      buildOptions?: WorkspaceRuntimeBuildOptions,
    ): Promise<import('./workspace-registry.js').WorkspaceRuntime> => {
      const provenance = buildOptions?.provenance ?? 'existing';
      // HTTP clients cannot choose provenance. This second boundary prevents a
      // future caller from granting managed trust to an arbitrary directory.
      if (
        provenance === 'managed-scratch' &&
        (!managedScratchRoot ||
          !isManagedScratchChild(cwd, managedScratchRoot.canonicalRoot))
      ) {
        throw new Error(
          'Managed scratch runtime must use an accepted direct child directory',
        );
      }
      if (provenance === 'live-conversation') {
        await liveConversationWorkspace.assertExactRoot(cwd);
      }
      if (provenance === 'standby-bound' && opts.standbyOnly !== true) {
        throw new Error(
          'Standby-bound runtime provenance is only available in --standby-only mode',
        );
      }
      const workflowTrustAdmission: WorkflowTrustAdmission =
        buildOptions?.snapshot
          ? (workflowTrustAdmissions.get(buildOptions.snapshot) ?? {
              snapshot: buildOptions.snapshot,
              publication: -1,
            })
          : await readWorkflowTrustAdmission();
      const snapshot = workflowTrustAdmission.snapshot;
      const decision =
        buildOptions?.decision ??
        trustPolicy.evaluateDaemonWorkspaceTrust(snapshot, cwd);
      const trusted =
        provenance === 'managed-scratch' ||
        provenance === 'live-conversation' ||
        provenance === 'standby-bound'
          ? true
          : (buildOptions?.trusted ?? decision.targetTrusted);
      sandbox.assertDynamicAllowed();
      let wsSettings: ReturnType<SettingsRuntime['loadSettings']> | undefined;
      try {
        wsSettings = settingsRuntime.settings.loadSettings(cwd, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
        });
      } catch (err) {
        if (err instanceof InvalidExecutionSandboxConfigError) throw err;
        // Match the startup secondary-workspace path: surface why full settings
        // couldn't be read instead of silently falling back to defaults.
        writeStderrLine(
          `qwen serve: could not read full settings for dynamic workspace ` +
            `${cwd} (${err instanceof Error ? err.message : String(err)}); ` +
            `falling back to defaults.`,
        );
      }
      await sandbox.assertRuntime(
        wsSettings?.merged,
        'dynamic workspace runtime',
      );
      const wsEnv = createRuntimeEnvMetadata(cwd, wsSettings, trusted);
      const wsCustomIgnoreFiles =
        wsSettings?.merged.context?.fileFiltering?.customIgnoreFiles;
      const wsContextFilename =
        extractContextFilename(wsSettings?.merged.context?.fileName) ??
        contextFilenameForInit ??
        'QWEN.md';
      const wsHash = core.hashDaemonWorkspace(cwd);
      const generationGuard =
        buildOptions?.generationGuard ??
        runtime.createWorkspaceGenerationGuard();
      const runtimeBoundWorkspaces = buildOptions?.boundWorkspaces ?? [cwd];
      const wsFsFactory = runtime.resolveBridgeFsFactory({
        boundWorkspaces: runtimeBoundWorkspaces,
        trusted,
        emit: deps.fsAuditEmit,
        pathLocks: sharedPathLocks,
        generationGuard,
        ...(wsCustomIgnoreFiles !== undefined
          ? { customIgnoreFiles: wsCustomIgnoreFiles }
          : {}),
      });
      const wsRouteFsFactory =
        buildOptions?.primary === true && runtimeBoundWorkspaces.length > 1
          ? runtime.resolveBridgeFsFactory({
              boundWorkspaces: [cwd],
              trusted,
              emit: deps.fsAuditEmit,
              pathLocks: sharedPathLocks,
              generationGuard,
              ...(wsCustomIgnoreFiles !== undefined
                ? { customIgnoreFiles: wsCustomIgnoreFiles }
                : {}),
            })
          : wsFsFactory;
      const wsChannelFactoryOptions = makeChannelFactoryOptions(
        wsHash,
        wsEnv.effectiveEnv,
      );
      const rawWsChannelFactory = runtime.createSpawnChannelFactory(
        wsChannelFactoryOptions,
      );
      const wsRef: { current?: WorkspaceRuntime } = {};
      const wsChannelFactory =
        buildOptions?.primary === true
          ? wrapPrimaryChannelFactory(
              rawWsChannelFactory,
              cwd,
              () => wsRef.current,
            )
          : rawWsChannelFactory;
      const wsClientMcpRegistry = new ClientMcpSenderRegistry();
      // eslint-disable-next-line prefer-const
      let wsBridgeRef:
        | ReturnType<typeof runtime.createAcpSessionBridge>
        | undefined;
      const wsSubSessionLauncher = createSubSessionLauncher({
        modelPolicyEnv:
          provenance === 'live-conversation' || readSshWorkspace(cwd)
            ? undefined
            : wsEnv.effectiveEnv,
        getBridge: () => wsBridgeRef,
        getArchiveCoordinator: getSubSessionArchiveCoordinator,
        restoreColdWorktreeSession: restorerFor(() => wsRef.current),
        getWorktreeRoot: () =>
          loadOptionalWorkspaceWorktreeRoot(cwd, wsEnv.effectiveEnv, trusted),
        getDiskSpaceSnapshot: diskSpace.getSnapshot,
        boundWorkspace: cwd,
        workspaceId: wsHash,
        runtimeBaseDir: wsEnv.sessionRuntimeBaseDir,
        ...(provenance === 'live-conversation'
          ? {
              notifySentCompletion: true,
              getStandaloneSessionService: () =>
                (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
                  'standaloneSessionService'
                ],
              isolatedWorkspace: {
                materializeDirectory: (sessionId: string) =>
                  liveConversationWorkspace.materializeConversationDirectory(
                    sessionId,
                  ),
                discardEmptyDirectory: (sessionId: string) =>
                  liveConversationWorkspace.discardEmptyConversationDirectory(
                    sessionId,
                  ),
              },
            }
          : {}),
        ...subSessionConcurrencyCapsFromSettings(
          wsSettings?.merged.serve ?? {},
        ),
        resolveWorkspace: subSessionWorkspaces.resolve,
        isTrusted: (bridge) => subSessionWorkspaces.isTrusted(cwd, bridge),
      });
      const wsPromptLedger =
        provenance === 'live-conversation'
          ? undefined
          : runtime.createPromptLedgerSink(cwd, wsEnv.sessionRuntimeBaseDir);
      const releaseWsHistoryOwner = retainHistory(
        wsEnv.sessionRuntimeBaseDir,
        cwd,
      );
      let wsBridge: ReturnType<typeof runtime.createAcpSessionBridge>;
      try {
        const wsAttachmentsRoots = sessionAttachmentsRoots(
          cwd,
          wsEnv.sessionRuntimeBaseDir,
        );
        wsBridge = runtime.createAcpSessionBridge({
          isWorkflowModeWriteAllowed: createRuntimeWorkflowOwnerCheck(
            cwd,
            () => wsBridgeRef,
            generationGuard,
          ),
          onWorkflowAncestorTrust: createRuntimeWorkflowAncestorTrustHandler(
            cwd,
            () => wsBridgeRef,
            generationGuard,
            workflowTrustAdmission,
          ),
          artifactSnapshotRuntimeBaseDir: wsEnv.sessionRuntimeBaseDir,
          resolveWorktreeRoot: () =>
            loadOptionalWorkspaceWorktreeRoot(cwd, wsEnv.effectiveEnv, trusted),
          sessionAttachmentsRoot: wsAttachmentsRoots.root,
          sessionAttachmentsFallbackRoot: wsAttachmentsRoots.fallback,
          clientMcpSender: wsClientMcpRegistry.lookup,
          onControlRpcOutcome: hostResources.recordAcpControlRpcOutcome,
          onCreateSubSession: wsSubSessionLauncher.launch,
          onQuerySubSessions: wsSubSessionLauncher.queryOutgoing,
          onResolveSubSessionWorkspace: wsSubSessionLauncher.resolveDestination,
          onSessionReference: bindSessionReference(wsRef),
          ...desktopProjectOptions(cwd, generationGuard),
          onUpdateAutofixWatch: watch.bind(() => wsBridgeRef, generationGuard),
          onCreateCurrentSessionScheduledTask:
            createCurrentSessionScheduledTaskHandler(
              cwd,
              wsEnv.sessionRuntimeBaseDir,
              () => wsBridgeRef,
              () => generationGuard.assertOpen(),
            ),
          onChannelDelivery: createBoundChannelDeliveryHandler(
            cwd,
            () => channelWorkerManager,
            channelDeliveryAuthorizations,
            daemonLog,
            channelDeliveryDiagnosticRedaction,
            wsEnv.sessionRuntimeBaseDir,
          ),
          maxSessions: opts.maxSessions,
          ...(opts.restoreAskUserQuestion === true
            ? { restoreAskUserQuestion: true }
            : {}),
          freshSessionAdmission: totalSessionAdmission.admit,
          sessionLifecycle: (event) => {
            if (event.type === 'registered' && generationGuard.closed) return;
            if (
              event.type === 'removed' &&
              provenance === 'live-conversation' &&
              wsBridgeRef
            ) {
              (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
                'standaloneSessionService'
              ]?.releaseDirectoryPin(event.sessionId, wsBridgeRef);
            }
            sessionOwnerIndex.handleBridgeSessionLifecycle(event);
          },
          ...(opts.maxPendingPromptsPerSession !== undefined
            ? { maxPendingPromptsPerSession: opts.maxPendingPromptsPerSession }
            : {}),
          ...(opts.eventRingSize !== undefined
            ? { eventRingSize: opts.eventRingSize }
            : {}),
          eventRingMaxBytes,
          ...(opts.compactedReplayMaxBytes !== undefined
            ? { compactedReplayMaxBytes: opts.compactedReplayMaxBytes }
            : {}),
          ...(opts.maxJournalEvents !== undefined
            ? { maxJournalEvents: opts.maxJournalEvents }
            : {}),
          ...(opts.maxJournalBytes !== undefined
            ? { maxJournalBytes: opts.maxJournalBytes }
            : {}),
          ...(journalGrowthPoolBytes !== undefined
            ? {
                journalGrowthPoolBytes,
                journalGrowthSessionLimits,
                registerJournalGrowthSessionLimits,
              }
            : {}),
          ...(opts.channelIdleTimeoutMs !== undefined
            ? { channelIdleTimeoutMs: opts.channelIdleTimeoutMs }
            : {}),
          ...(opts.initializeTimeoutMs !== undefined
            ? { initializeTimeoutMs: opts.initializeTimeoutMs }
            : {}),
          sessionRestoreTimeoutMs,
          sharedSessionReaper: buildSharedSessionReaper,
          ...(opts.sessionReapIntervalMs !== undefined
            ? { sessionReapIntervalMs: opts.sessionReapIntervalMs }
            : {}),
          ...(opts.sessionIdleTimeoutMs !== undefined
            ? { sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs }
            : {}),
          sessionPromptSettledCloseGraceMs: sessionPromptSettledCloseGraceMs(
            opts.sessionPromptSettledCloseGraceMs,
          ),
          ...attachBridgeOpts,
          ...(opts.permissionResponseTimeoutMs !== undefined
            ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
            : {}),
          boundWorkspace: cwd,
          runtimeEpochSource: runtimeEpochSourceFor(cwd),
          acquireMcpAuthentication,
          // Live-conversation workspaces keep transcripts outside the
          // runtime storage layout, so no ledger sink is wired there.
          ...(wsPromptLedger ? { promptLedger: wsPromptLedger } : {}),
          sessionShellCommandEnabled,
          // Only the Conversations runtime's children carry the private
          // provenance marker; every other workspace keeps the shared
          // overrides' explicit removal.
          childEnvOverrides:
            provenance === 'live-conversation'
              ? {
                  ...childEnvOverrides,
                  [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
                    PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
                }
              : childEnvOverrides,
          // The Conversations runtime hosts only daemon-owned standalone
          // conversations and the sessions they start, which stay on Legacy,
          // so it keeps a single factory.
          ...(opts.experimentalPairedEngines &&
          provenance !== 'live-conversation'
            ? {
                executionEngines: runtime.createPairedExecutionEngines({
                  legacy: wsChannelFactory,
                  managed: runtime.createManagedExecutionEngine({
                    legacy: wsChannelFactoryOptions,
                    host: {
                      workspaceCwd: cwd,
                      workspaceTrusted: trusted,
                      environment: wsEnv.effectiveEnv,
                      forwardedArgs: acpChildExtraArgs(opts) ?? [],
                      hasLiveMcpServers: () =>
                        wsBridgeRef?.hasRuntimeMcpServers() === true,
                    },
                  }),
                  runtimeBaseDir: wsEnv.sessionRuntimeBaseDir,
                  getWorktreeRoot: () =>
                    loadOptionalWorkspaceWorktreeRoot(
                      cwd,
                      wsEnv.effectiveEnv,
                      trusted,
                    ),
                }),
              }
            : { channelFactory: wsChannelFactory }),
          externalToolGuard: daemonToolGuardHandler,
          onDiagnosticLine: diagnosticSink,
          telemetry: createRuntimeBridgeTelemetry(wsHash),
          ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
          ...(permissionConsensusQuorum !== undefined
            ? {
                permissionConsensusQuorum,
              }
            : {}),
          permissionAudit: permissionAuditPublisher,
          statusProvider: runtime.createDaemonStatusProvider({
            env: wsEnv.effectiveEnv,
          }),
          ...createSameHostBridgeOptions({
            workspaceCwd: cwd,
            fsFactory: wsFsFactory,
            isWorkspaceTrusted: () => trusted,
            sessionRuntimeBaseDir: wsEnv.sessionRuntimeBaseDir,
            daemonLog,
          }),
          persistApprovalMode: createPersistApprovalMode(
            generationGuard,
            () => trusted,
          ),
        });
      } catch (err) {
        await wsSubSessionLauncher.stop();
        releaseWsHistoryOwner();
        throw err;
      }
      runtime.bindBridgePromptLedger(wsBridge, wsPromptLedger);
      wsBridgeRef = wsBridge;
      const enableWorkspaceModelPreferences =
        workspaceModelPreferences && provenance !== 'live-conversation';
      let wsService: ReturnType<typeof runtime.createDaemonWorkspaceService>;
      try {
        wsService = runtime.createDaemonWorkspaceService({
          boundWorkspace: cwd,
          isWorkspaceTrusted: () => trusted,
          assertGenerationOpen: () => generationGuard.assertOpen(),
          contextFilename: wsContextFilename,
          statusProvider: runtime.createDaemonStatusProvider({
            env: wsEnv.effectiveEnv,
          }),
          workspaceModelPreferences: enableWorkspaceModelPreferences,
          workspaceProvidersStatusProvider:
            runtime.createWorkspaceProvidersStatusProvider({
              env: wsEnv.effectiveEnv,
              workspaceTrusted: trusted,
              workspaceModelPreferences: enableWorkspaceModelPreferences,
            }),
          workspaceSkillsStatusProvider:
            runtime.createWorkspaceSkillsStatusProvider({
              workspaceTrusted: trusted,
            }),
          skillInstallEnv: wsEnv.effectiveEnv,
          voiceEnv: wsEnv.effectiveEnv,
          ...(buildOptions?.primary === true
            ? {}
            : { voiceSettingsScope: WORKSPACE_SETTING_SCOPE }),
          isChannelLive: () =>
            wsBridge.isWorkspaceControlLive?.() ?? wsBridge.isChannelLive(),
          preheatAcpChild: () => wsBridge.preheat(),
          persistDisabledTools: persistDisabledToolsFn,
          persistDisabledSkills: persistDisabledSkillsFn,
          persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
          persistSetting: persistSettingFn,
          persistSettings: persistSettingsFn,
          getVoiceCacheVersion,
          reloadDaemonEnv: (workspace, assertGenerationOpen) =>
            withSettingsLock(workspace, async () => {
              assertGenerationOpen?.();
              const fresh = settingsRuntime.settings.loadSettings(workspace, {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !trusted,
                workspaceTrusted: trusted,
              });
              assertGenerationOpen?.();
              // Mirror the startup secondary-workspace path: rebuild the runtime
              // env snapshot and update the metadata so `.env` changes actually
              // propagate to child processes spawned by this workspace's bridge.
              let runtimeEnvironmentApplied = false;
              let refreshedRuntimeEnv: ReturnType<
                EnvironmentRuntime['buildRuntimeEnvironment']
              >;
              try {
                refreshedRuntimeEnv = buildExcludedRuntimeEnvironment(
                  settingsRuntime.environment,
                  fresh.merged,
                  workspace,
                  trusted,
                );
              } catch (err) {
                wsEnv.metadata.fallbackReason =
                  err instanceof Error ? err.message : String(err);
                daemonLog.warn(
                  'failed to rebuild dynamic runtime env snapshot before daemon env reload; preserving previous runtime env',
                  {
                    workspace,
                    error: wsEnv.metadata.fallbackReason,
                  },
                );
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied,
                };
              }
              logRuntimeEnvFileReadFailures(workspace, refreshedRuntimeEnv);
              mcpProvenance.stageReloadProvenance(refreshedRuntimeEnv, fresh);
              if (refreshedRuntimeEnv.envFileReadFailed) {
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied: false,
                };
              }
              const result = reloadExcludedEnvironment(
                settingsRuntime.settings,
                fresh.merged,
                workspace,
                trusted,
                mcpProvenance.reloadOptionsFor(fresh),
              );
              if (result.envFileReadFailed) {
                return {
                  updatedKeys: [],
                  removedKeys: [],
                  runtimeEnvironmentApplied: false,
                };
              }
              try {
                wsEnv.replace(refreshedRuntimeEnv.effectiveEnv);
                wsEnv.metadata.workflowsEnabledBySettings =
                  fresh.merged.tools?.workflowsEnabled === true;
                wsEnv.metadata.envFileReadFailed =
                  refreshedRuntimeEnv.envFileReadFailed;
                wsEnv.metadata.envFileReadFailures.splice(
                  0,
                  wsEnv.metadata.envFileReadFailures.length,
                  ...refreshedRuntimeEnv.envFileReadFailures,
                );
                wsEnv.metadata.overlayKeys.splice(
                  0,
                  wsEnv.metadata.overlayKeys.length,
                  ...refreshedRuntimeEnv.overlayKeys,
                );
                wsEnv.metadata.envFilePaths.splice(
                  0,
                  wsEnv.metadata.envFilePaths.length,
                  ...refreshedRuntimeEnv.envFilePaths,
                );
                delete wsEnv.metadata.fallbackReason;
                runtimeEnvironmentApplied = true;
                bumpVoiceCacheVersion();
                return { ...result, runtimeEnvironmentApplied };
              } catch (err) {
                wsEnv.metadata.fallbackReason =
                  err instanceof Error ? err.message : String(err);
                daemonLog.warn(
                  'failed to apply dynamic runtime env snapshot after daemon env reload; preserving previous runtime env',
                  {
                    workspace,
                    error: wsEnv.metadata.fallbackReason,
                  },
                );
                return { ...result, runtimeEnvironmentApplied };
              }
            }),
          reloadModelProvidersDaemonEnv: (workspace, assertGenerationOpen) =>
            reloadRuntimeOverlaySnapshotForModelProviders(
              workspace,
              trusted,
              wsEnv,
              assertGenerationOpen,
            ),
          queryWorkspaceStatus: (method, idle, params) =>
            wsBridge.queryWorkspaceStatus(method, idle, params),
          invokeWorkspaceCommand: (method, ...args) =>
            wsBridge.invokeWorkspaceCommand(method, ...args),
          refreshExtensionsForAllSessions: (sessionIds) =>
            sessionIds === undefined
              ? wsBridge.refreshExtensionsForAllSessions()
              : wsBridge.refreshExtensionsForAllSessions(undefined, {
                  sessionIds,
                }),
          publishWorkspaceEvent: (event) => {
            if (
              buildOptions?.primary === true &&
              (event.type === 'settings_changed' ||
                event.type === 'settings_reloaded')
            ) {
              invalidatePrimaryServeFeaturesCache();
            }
            wsBridge.publishWorkspaceEvent(event);
          },
        });
      } catch (err) {
        await wsSubSessionLauncher.stop();
        if (await stopUnpublishedBridge(wsBridge)) releaseWsHistoryOwner();
        throw err;
      }
      // Register shared-array cleanup only after the runtime is fully built, so
      // a throw during createDaemonWorkspaceService (or any later step) can't
      // leave an orphaned bridge/channel in the shutdown arrays.
      runtimeBridges.push(wsBridge);
      internalRuntimeBridgesForCleanup.push(wsBridge);
      subSessionStoppers.push(wsSubSessionLauncher.stop);
      const wsRuntime: WorkspaceRuntime = {
        workspaceId: wsHash,
        workspaceCwd: cwd,
        sessionRuntimeBaseDir: wsEnv.sessionRuntimeBaseDir,
        ...(buildOptions?.displayName !== undefined
          ? { displayName: buildOptions.displayName }
          : provenance === 'live-conversation'
            ? { displayName: 'Conversations' }
            : {}),
        primary: buildOptions?.primary ?? false,
        trusted,
        crossWorkspaceSessionReferences,
        provenance,
        removable:
          buildOptions?.removable ??
          (provenance !== 'live-conversation' &&
            provenance !== 'standby-bound'),
        ...(buildOptions?.startup ? { startup: true } : {}),
        registrationIds: [...(buildOptions?.registrationIds ?? [])],
        env: wsEnv.metadata,
        bridge: wsBridge,
        workspaceService: wsService,
        routeFileSystemFactory: wsRouteFsFactory,
        clientMcpSenderRegistry: wsClientMcpRegistry,
        generationGuard,
        trustMaterialization:
          buildOptions?.trustMaterialization ??
          JSON.stringify({
            trusted,
            boundWorkspaces: [...runtimeBoundWorkspaces].sort(),
          }),
      };
      wsRef.current = wsRuntime;
      runtimeReleases.set(wsRuntime, releaseWsHistoryOwner);
      subSessionWorkspaces.register(wsRuntime, wsSubSessionLauncher);
      if (provenance === 'existing' && !buildOptions?.snapshot) {
        const latest = await trustPolicy.readDaemonTrustPolicySnapshot();
        if (latest.revision !== snapshot.revision) {
          generationGuard.close();
          await wsSubSessionLauncher.stop();
          const bridgeStopped = await stopUnpublishedBridge(
            wsBridge,
            'trust_reconfigured',
          );
          removeArrayValue(subSessionStoppers, wsSubSessionLauncher.stop);
          removeArrayValue(runtimeBridges, wsBridge);
          removeArrayValue(internalRuntimeBridgesForCleanup, wsBridge);
          if (bridgeStopped) releaseWsHistoryOwner();
          if ((buildOptions?.validationAttempt ?? 0) >= 2) {
            throw new Error(
              'Workspace trust policy kept changing during runtime creation.',
            );
          }
          const { generationGuard: _staleGuard, ...retryOptions } =
            buildOptions ?? {};
          return createDynamicWorkspaceRuntime(cwd, {
            ...retryOptions,
            validationAttempt: (buildOptions?.validationAttempt ?? 0) + 1,
          });
        }
      }
      if (
        wsRuntime.primary &&
        wsRuntime.trusted &&
        opts.profile !== 'hosted-harness'
      ) {
        scheduleBranchWorktreeRecovery(
          cwd,
          wsRuntime,
          wsBridge,
          generationGuard,
        );
        if (runtimeStartupSettled) {
          branchWorktreeRecoveryTracker.startPending();
        }
      }
      return wsRuntime;
    };

    const disposeUnpublishedWorkspaceRuntime = (
      unpublished: WorkspaceRuntime,
    ): Promise<void> => {
      const existing = runtimeCleanupPromises.get(unpublished);
      if (existing) return existing;
      const cleanup = (async () => {
        unpublished.generationGuard?.close();
        runtime
          .getWorkspaceRuntimeCoordinatorIfSupported(unpublished)
          ?.dispose();
        const stopSubSessions =
          subSessionWorkspaces.getLauncher(unpublished)?.stop;
        try {
          await stopSubSessions?.('workspace_stopped');
        } catch {
          // Continue to bridge teardown.
        }
        let bridgeStopped = false;
        try {
          if (shutdownBridges.has(unpublished.bridge)) {
            bridgeStopped = true;
          } else {
            bridgeStopped = await stopUnpublishedBridge(
              unpublished.bridge,
              'workspace_removed',
            );
          }
        } finally {
          if (bridgeStopped) {
            if (stopSubSessions) {
              removeArrayValue(subSessionStoppers, stopSubSessions);
            }
            removeArrayValue(runtimeBridges, unpublished.bridge);
            removeArrayValue(
              internalRuntimeBridgesForCleanup,
              unpublished.bridge,
            );
            shutdownBridges.add(unpublished.bridge);
            runtimeReleases.get(unpublished)?.();
            runtimeReleases.delete(unpublished);
          }
        }
      })();
      runtimeCleanupPromises.set(unpublished, cleanup);
      void cleanup.catch(() => {
        if (runtimeCleanupPromises.get(unpublished) === cleanup) {
          runtimeCleanupPromises.delete(unpublished);
        }
      });
      return cleanup;
    };

    const serveAppForRuntimeLifecycle: {
      current: Application | undefined;
    } = { current: undefined };
    const workspaceRuntimeRemoval = {
      async runtimeAdded(runtimeAdded: WorkspaceRuntime): Promise<void> {
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const startScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'startScheduledTaskKeepaliveForWorkspace'
        ] as ((runtime: WorkspaceRuntime) => void) | undefined;
        startScheduledTaskKeepaliveForWorkspace?.(runtimeAdded);
        if (runtimeAdded.provenance === 'live-conversation') return;
        discoveryTracker.syncWorkspaces(
          discoveryWorkspaceCwds(workspaceRegistry),
        );
        channelWebhookEnvByWorkspace.set(
          runtimeAdded.workspaceCwd,
          workspaceRuntimeEffectiveEnv(runtimeAdded, daemonRuntimeBaseEnv),
        );
        channelWebhookConfigVersion += 1;
        refreshChannelWebhookConfigs?.();
        // Nothing below waits on the channel-control lane. This hook runs under
        // the daemon-wide runtime-topology gate, and the lane can be occupied
        // for up to the channel startup budget by a worker that never becomes
        // ready — another workspace's, for all this registration knows. Waiting
        // there would hold every registration and trust reconcile behind it,
        // including workspaces that configure no channels at all. The lane
        // keeps these operations in order on its own.
        if (channelWorkerManager) {
          const manager = channelWorkerManager;
          const activatedCwd = runtimeAdded.workspaceCwd;
          const activatedTrusted = runtimeAdded.trusted;
          void (async () => {
            try {
              if (activatedTrusted) {
                await manager.restoreWorkspace(activatedCwd);
              }
              await manager.refreshWorkspaces();
            } catch (err) {
              daemonLog.error(
                'workspace channel worker startup error',
                err instanceof Error ? err : null,
              );
            } finally {
              writeChannelWorkerPidfile();
            }
          })();
        }
        // A workspace that registers after boot brings up its own
        // `serve.channels`, once. Activation fires again when a workspace is
        // removed and registered again, or when its trust is re-materialized,
        // and restoring there would undo an operator who stopped one of those
        // channels in between — which is the one thing #11452 asks this not to
        // do. An explicit `--channel` selection bounds what this daemon hosts
        // at boot, so it bounds this too, and the primary workspace is boot's
        // business rather than this path's.
        const workspaceCwd = runtimeAdded.workspaceCwd;
        if (
          !runtimeAdded.trusted ||
          runtimeAdded.primary ||
          channelSelectionFromFlag ||
          lateRestoredWorkspaces.has(workspaceCwd) ||
          // A remote workspace's `serve.channels` is not this daemon's to
          // host, the same exclusion boot applies.
          readSshWorkspace(workspaceCwd)
        ) {
          return;
        }
        if (channelHostingStoppedByOperator) {
          // Registering a workspace is not an instruction to turn hosting back
          // on after an operator stopped it; that waits for a
          // `PUT /workspace/channel`, or the next boot reading the settings.
          daemonLog.info(
            'skipping serve.channels for a workspace registered after boot: channel hosting was stopped',
            { workspaceCwd },
          );
          return;
        }
        if (channelHostingDeclinedByConflict) {
          // Skipped before the once-per-run mark below, like the operator
          // stop: a workspace refused while the boot decline stands must get
          // its restore back when an explicit commit clears the gate and it
          // registers again (#17479).
          daemonLog.info(
            'skipping serve.channels for a workspace registered after boot: channel hosting was declined at boot',
            { workspaceCwd, reason: channelDeclineReason },
          );
          return;
        }
        if (channelWorkerManager?.state().selection?.mode === 'all') {
          // One flat selection cannot say "everything the primary workspace
          // has, plus these two"; `all` stays what it is.
          return;
        }
        const requested = startupChannelsForWorkspace(workspaceCwd);
        if (requested.length === 0) return;
        // Recorded before the hosted names are filtered out: a workspace whose
        // every name was already hosted has had its restore, and coming back
        // later must not bring up a name an operator stopped in between.
        lateRestoredWorkspaces.add(workspaceCwd);
        // The names join the committed selection inside the channel-control
        // lane, which is what orders this restore behind every change queued
        // before it: the committed selection is read there, not here, because
        // an earlier restore may still be starting its workers and each commit
        // replaces the whole selection. The recorded stop is checked there too,
        // so a `DELETE` queued ahead of this restore binds it.
        daemonLog.info(
          'restoring serve.channels for a workspace registered after boot',
          { workspaceCwd, channels: requested },
        );
        void addChannelsToSelection(requested)
          .catch((err: unknown) => {
            // Redacted the way the boot restore's failures are: this message
            // can carry an adapter's own error text, and adapters hold tokens.
            daemonLog.error(
              `serve.channels for a workspace registered after boot were not restored: ${sanitizeLogText(
                redactLogCredentials(
                  err instanceof Error ? err.message : String(err),
                ),
                512,
              )}`,
              null,
              { workspaceCwd },
            );
            // Shutting down is not a restore failure to report.
            if (channelControlDraining) return;
            channelRestoreFailures.record(
              buildLateChannelRestoreFailures(
                workspaceCwd,
                requested,
                channelWorkerManager?.committedChannelNames() ?? [],
                err,
              ),
            );
          })
          .finally(() => {
            writeChannelWorkerPidfile();
          });
      },
      beginDrain(runtimeToDrain: WorkspaceRuntime): void {
        if (runtimeToDrain.primary) {
          if (bridgeRef === runtimeToDrain.bridge) bridgeRef = undefined;
          invalidatePrimaryServeFeaturesCache();
        }
        totalSessionAdmission.beginWorkspaceDrain(runtimeToDrain.workspaceCwd);
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWorkerManager?.beginWorkspaceDrain(
            runtimeToDrain.workspaceCwd,
          );
        }
        workspaceVoiceCoordinator.beginWorkspaceDrain(runtimeToDrain);
        channelWebhookEnvByWorkspace.delete(runtimeToDrain.workspaceCwd);
        channelWebhookConfigVersion += 1;
        refreshChannelWebhookConfigs?.();
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const stopScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'stopScheduledTaskKeepaliveForWorkspace'
        ] as ((workspaceCwd: string) => Promise<void> | undefined) | undefined;
        try {
          stopScheduledTaskKeepaliveForWorkspace?.(runtimeToDrain.workspaceCwd);
        } catch (err) {
          daemonLog.error(
            'workspace scheduled-task drain error',
            err instanceof Error ? err : null,
          );
        }
      },
      cancelDrain(runtimeToDrain: WorkspaceRuntime): void {
        if (runtimeToDrain.primary && bridgeRef === undefined) {
          bridgeRef = runtimeToDrain.bridge;
          invalidatePrimaryServeFeaturesCache();
        }
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWorkerManager?.cancelWorkspaceDrain(
            runtimeToDrain.workspaceCwd,
          );
        }
        totalSessionAdmission.cancelWorkspaceDrain(runtimeToDrain.workspaceCwd);
        workspaceVoiceCoordinator.cancelWorkspaceDrain(runtimeToDrain);
        if (runtimeToDrain.provenance !== 'live-conversation') {
          channelWebhookEnvByWorkspace.set(
            runtimeToDrain.workspaceCwd,
            workspaceRuntimeEffectiveEnv(runtimeToDrain, daemonRuntimeBaseEnv),
          );
          channelWebhookConfigVersion += 1;
          refreshChannelWebhookConfigs?.();
        }
        const app =
          serveAppForRuntimeLifecycle.current ??
          runtimeApp ??
          runtimeAppForCleanup;
        const startScheduledTaskKeepaliveForWorkspace = app?.locals?.[
          'startScheduledTaskKeepaliveForWorkspace'
        ] as ((runtime: WorkspaceRuntime) => void) | undefined;
        try {
          startScheduledTaskKeepaliveForWorkspace?.(runtimeToDrain);
        } catch (err) {
          daemonLog.error(
            'workspace scheduled-task drain rollback error',
            err instanceof Error ? err : null,
          );
        }
      },
      completeDrain(runtimeToDrain: WorkspaceRuntime): {
        discoveryRecordUpdated: boolean;
      } {
        totalSessionAdmission.completeWorkspaceDrain(
          runtimeToDrain.workspaceCwd,
        );
        workspaceVoiceCoordinator.completeWorkspaceDrain(runtimeToDrain);
        if (runtimeToDrain.provenance === 'live-conversation') {
          return { discoveryRecordUpdated: true };
        }
        return {
          discoveryRecordUpdated: discoveryTracker.syncWorkspaces(
            discoveryWorkspaceCwds(
              workspaceRegistry,
              runtimeToDrain.workspaceCwd,
            ),
            runtimeToDrain.workspaceCwd,
          ),
        };
      },
      getActivity(runtimeToDrain: WorkspaceRuntime) {
        return {
          pendingSessionStarts: totalSessionAdmission.snapshotForWorkspace(
            runtimeToDrain.workspaceCwd,
          ).inFlight,
          channelWorkers:
            runtimeToDrain.provenance === 'live-conversation'
              ? 0
              : (channelWorkerManager?.workspaceActivity(
                  runtimeToDrain.workspaceCwd,
                ) ?? 0),
          voiceSessions:
            workspaceVoiceCoordinator.getWorkspaceActivity(runtimeToDrain),
        };
      },
      disposeRuntime(
        runtimeToDrain: WorkspaceRuntime,
        reason:
          | 'daemon_shutdown'
          | 'workspace_removed'
          | 'trust_reconfigured' = 'workspace_removed',
      ): Promise<void> {
        const existing = runtimeCleanupPromises.get(runtimeToDrain);
        if (existing) return existing;
        const cleanup = (async () => {
          runtime
            .getWorkspaceRuntimeCoordinatorIfSupported(runtimeToDrain)
            ?.dispose();
          if (runtimeToDrain.generationGuard) {
            await branchWorktreeRecoveryTracker.drainWorkspace(
              runtimeToDrain.workspaceCwd,
              runtimeToDrain.generationGuard,
            );
          }
          const containmentErrors: Error[] = [];
          try {
            await workspaceVoiceCoordinator.disposeRuntime(
              runtimeToDrain,
              reason,
            );
          } catch (err) {
            daemonLog.error(
              'workspace voice cleanup error',
              err instanceof Error ? err : null,
            );
          }
          if (
            reason === 'trust_reconfigured' &&
            workspaceVoiceCoordinator.getWorkspaceActivity(runtimeToDrain) > 0
          ) {
            containmentErrors.push(
              new Error('Workspace voice sessions are still active.'),
            );
          }
          const stopSubSessions =
            subSessionWorkspaces.getLauncher(runtimeToDrain)?.stop;
          try {
            await stopSubSessions?.(
              reason === 'daemon_shutdown' ? undefined : 'workspace_stopped',
            );
          } catch {
            // Continue to bridge teardown.
          }
          if (
            reason !== 'daemon_shutdown' &&
            runtimeToDrain.provenance !== 'live-conversation'
          ) {
            const managerForRemoval =
              channelWorkerManager ??
              (channelWorkerManagerStarting
                ? await channelWorkerManagerStarting.catch(() => undefined)
                : undefined);
            if (managerForRemoval) {
              await managerForRemoval
                .removeWorkspace(runtimeToDrain.workspaceCwd, {
                  permanent: reason === 'workspace_removed',
                })
                .catch((err) => {
                  daemonLog.error(
                    'workspace channel worker cleanup error',
                    err instanceof Error ? err : null,
                  );
                });
              try {
                await managerForRemoval.refreshWorkspaces();
              } catch (err) {
                channelWorkspaceGroups = (channelWorkspaceGroups ?? []).filter(
                  (group) => group.workspaceCwd !== runtimeToDrain.workspaceCwd,
                );
                channelWebhookConfigVersion += 1;
                refreshChannelWebhookConfigs?.();
                daemonLog.error(
                  'workspace channel worker topology refresh error',
                  err instanceof Error ? err : null,
                );
              }
              writeChannelWorkerPidfile();
              if (
                reason === 'trust_reconfigured' &&
                managerForRemoval.workspaceActivity(
                  runtimeToDrain.workspaceCwd,
                ) > 0
              ) {
                containmentErrors.push(
                  new Error('Workspace channel workers are still active.'),
                );
              }
            }
          }
          if (reason !== 'daemon_shutdown') {
            const app =
              serveAppForRuntimeLifecycle.current ??
              runtimeApp ??
              runtimeAppForCleanup;
            const stopWorkspaceGitStateForWorkspace = app?.locals?.[
              'stopWorkspaceGitStateForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            const stopWorktreeStandbyPoolsForWorkspace = app?.locals?.[
              'stopWorktreeStandbyPoolsForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            const stopScheduledTaskKeepaliveForWorkspace = app?.locals?.[
              'stopScheduledTaskKeepaliveForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            const releaseWebTerminalsForWorkspace = app?.locals?.[
              'releaseWebTerminalsForWorkspace'
            ] as
              | ((workspaceCwd: string) => Promise<void> | undefined)
              | undefined;
            try {
              stopWorkspaceGitStateForWorkspace?.(runtimeToDrain.workspaceCwd);
            } catch (err) {
              daemonLog.error(
                'workspace git-state cleanup error',
                err instanceof Error ? err : null,
              );
            }
            try {
              await stopWorktreeStandbyPoolsForWorkspace?.(
                runtimeToDrain.workspaceCwd,
              );
            } catch (err) {
              daemonLog.error(
                'workspace worktree-standby cleanup error',
                err instanceof Error ? err : null,
              );
            }
            try {
              await stopScheduledTaskKeepaliveForWorkspace?.(
                runtimeToDrain.workspaceCwd,
              );
            } catch (err) {
              daemonLog.error(
                'workspace scheduled-task cleanup error',
                err instanceof Error ? err : null,
              );
            }
            try {
              releaseWebTerminalsForWorkspace?.(runtimeToDrain.workspaceCwd);
            } catch (err) {
              daemonLog.error(
                'workspace web-terminal cleanup error',
                err instanceof Error ? err : null,
              );
            }
          }
          let bridgeStopped = false;
          try {
            if (!shutdownBridges.has(runtimeToDrain.bridge)) {
              try {
                await runtimeToDrain.bridge.shutdown({ reason });
              } catch (shutdownError) {
                try {
                  runtimeToDrain.bridge.killAllSync();
                  daemonLog.warn(
                    'workspace bridge required forceful shutdown',
                    {
                      workspace: runtimeToDrain.workspaceCwd,
                      reason,
                      error:
                        shutdownError instanceof Error
                          ? shutdownError.message
                          : String(shutdownError),
                    },
                  );
                } catch (killError) {
                  throw new AggregateError(
                    [shutdownError, killError],
                    'Workspace bridge shutdown could not be confirmed.',
                  );
                }
                if (reason !== 'daemon_shutdown') throw shutdownError;
              }
            }
            bridgeStopped = true;
          } finally {
            if (bridgeStopped) {
              if (stopSubSessions) {
                removeArrayValue(subSessionStoppers, stopSubSessions);
              }
              removeArrayValue(runtimeBridges, runtimeToDrain.bridge);
              removeArrayValue(
                internalRuntimeBridgesForCleanup,
                runtimeToDrain.bridge,
              );
              shutdownBridges.add(runtimeToDrain.bridge);
              runtimeReleases.get(runtimeToDrain)?.();
            }
          }
          if (containmentErrors.length > 0) {
            throw new AggregateError(
              containmentErrors,
              'Workspace runtime containment could not be confirmed.',
            );
          }
        })();
        runtimeCleanupPromises.set(runtimeToDrain, cleanup);
        void cleanup.catch(() => {
          if (runtimeCleanupPromises.get(runtimeToDrain) === cleanup) {
            runtimeCleanupPromises.delete(runtimeToDrain);
          }
        });
        return cleanup;
      },
    };

    const channelManagementServices = new WeakMap<
      WorkspaceRuntime,
      Promise<ChannelManagementService>
    >();
    const channelManagementService = (
      targetRuntime: WorkspaceRuntime,
    ): Promise<ChannelManagementService> => {
      const existing = channelManagementServices.get(targetRuntime);
      if (existing) return existing;
      const pending = (async () => {
        if (!ensureChannelWorkerManager) {
          throw Object.assign(
            new Error('Channel worker manager is unavailable.'),
            { code: 'channel_worker_unavailable' },
          );
        }
        const [
          { createChannelManagementService },
          { WorkspaceChannelSettingsStore },
        ] = await Promise.all([
          import('./channel-management-service.js'),
          import('./channel-settings-store.js'),
        ]);
        const manager = await ensureChannelWorkerManager();
        const workerRuntime = await ensureChannelRuntime();
        const settingsRuntime = await loadSettingsRuntimeModules();
        return createChannelManagementService({
          workspaceCwd: targetRuntime.workspaceCwd,
          store: new WorkspaceChannelSettingsStore(targetRuntime.workspaceCwd),
          manager,
          loadChannelsConfig: (cwd) =>
            workerRuntime.loadChannelsConfig(
              cwd,
              settingsRuntime.settings.loadSettings(cwd, {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !targetRuntime.trusted,
                workspaceTrusted: targetRuntime.trusted,
              }),
            ),
          restoreFailures: channelRestoreFailures,
        });
      })();
      channelManagementServices.set(targetRuntime, pending);
      void pending.catch(() => {
        if (channelManagementServices.get(targetRuntime) === pending) {
          channelManagementServices.delete(targetRuntime);
        }
      });
      return pending;
    };

    const validateWorkspaceRuntimeForPublication = async (
      runtimeForPublication: WorkspaceRuntime,
    ): Promise<WorkspaceRuntime> => {
      let candidate = runtimeForPublication;
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = await trustPolicy.readDaemonTrustPolicySnapshot();
        const decision = trustPolicy.evaluateDaemonWorkspaceTrust(
          snapshot,
          candidate.workspaceCwd,
        );
        const materialization = JSON.stringify({
          trusted: decision.targetTrusted,
          boundWorkspaces: [candidate.workspaceCwd],
        });
        if (candidate.trustMaterialization === materialization) {
          return candidate;
        }

        candidate.generationGuard?.close();
        await workspaceRuntimeRemoval.disposeRuntime(
          candidate,
          'trust_reconfigured',
        );
        if (attempt === 2) {
          throw new Error(
            'Workspace trust policy kept changing before runtime publication.',
          );
        }
        candidate = await createDynamicWorkspaceRuntime(
          runtimeForPublication.workspaceCwd,
          {
            primary: runtimeForPublication.primary,
            removable: runtimeForPublication.removable,
            startup: runtimeForPublication.startup,
            displayName: runtimeForPublication.displayName,
            registrationIds: runtimeForPublication.registrationIds,
          },
        );
      }
      throw new Error('Workspace runtime publication validation failed.');
    };

    const watchResult = pinnedExecutionSandbox
      ? undefined
      : await watch.startReconciler({
          workspaceRegistry,
          fleet: autofixConcurrencyGate,
          getSessionPrRefreshTimer: () => sessionPrRefreshTimer,
          runtimeReady,
          addAppDrain: (drain) => serveAppLifecycle.addAppDrain(drain),
        });
    let autofixFleetAuditHooks:
      | import('./routes/autofix-pr-fleet.js').AutofixPrFleetAuditRouteHooks
      | undefined;
    let getPrWatchDiagnosticsSnapshot:
      | (() =>
          | import('./server/pr-watch-store.js').PrWatchDiagnosticsSnapshot
          | Promise<
              | import('./server/pr-watch-store.js').PrWatchDiagnosticsSnapshot
              | undefined
            >
          | undefined)
      | undefined;

    const historyRuntimeBaseDir = resolvePersistedHistoryRuntimeBaseDir(
      boundWorkspace,
      buildRuntimeGlobalLayersSnapshot ?? runtimeBootSettings,
      daemonRuntimeBaseEnv,
    );
    const app = runtime.createServeApp(opts, () => actualPort, {
      readWatchEvidence: watchResult?.reconciler.evidence,
      ...getHostCapabilities(),
      executionSandbox: pinnedExecutionSandbox,
      autofixFleet: autofixConcurrencyGate,
      getAutofixFleetAuditHooks: () => autofixFleetAuditHooks,
      repairModelRouter: prRepairModelRouter,
      getPrWatchDiagnostics: () => getPrWatchDiagnosticsSnapshot?.(),
      gitWorkspaceCloneAvailable,
      managedLocalWeb: deps.managedLocalWeb,
      ...(runtime.mountHostedHarnessSubsystem
        ? { mountHostedHarnessSubsystem: runtime.mountHostedHarnessSubsystem }
        : {}),
      restartForUpdate,
      daemonUpdateManualOnlyInstructions:
        deps.daemonUpdateManualOnlyInstructions,
      maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
      serveAppLifecycle,
      liveDiscoveryStableBaseDir,
      workspaceRegistry,
      subSessionWorkspaces,
      getSessionBridges: () => runtimeBridges,
      createWorkspaceRuntime: createDynamicWorkspaceRuntime,
      disposeUnpublishedWorkspaceRuntime,
      ...(standbyPool ? { standbyPool } : {}),
      registerPendingDirectBind: (canonicalWorkspaceCwd, request) => {
        pendingDirectBinds.set(canonicalWorkspaceCwd, request);
        return () => {
          if (pendingDirectBinds.get(canonicalWorkspaceCwd) === request) {
            pendingDirectBinds.delete(canonicalWorkspaceCwd);
          }
        };
      },
      onStandbyBindStateReady: (reader) => {
        standbyBindStateRef = reader;
      },
      ...(workspaceTrustHotReloadAvailable
        ? {
            validateWorkspaceRuntimeForPublication,
            runWorkspaceTrustOperation,
            getWorkspaceTrustPolicySnapshot: () => latestTrustPolicySnapshot,
          }
        : {}),
      managedScratchRoot,
      liveConversationWorkspace,
      readLiveConversationScheduledTasks,
      workspaceRegistrationStore,
      ...(historyRuntimeBaseDir !== undefined
        ? {
            persistedHistory: {
              skippedRegistrations,
              runtimeBaseDir: historyRuntimeBaseDir,
              discoveryDir: resolveDaemonDiscoveryDir(daemonRuntimeBaseEnv),
            },
          }
        : {}),
      workspaceRuntimeRemoval,
      workspaceTrustHotReloadAvailable,
      voiceCoordinator: workspaceVoiceCoordinator,
      bridge,
      webShellDir,
      remoteOAuth: remoteOAuthRuntime,
      ...primaryOriginBoot?.serveAppDeps(),
      boundWorkspace,
      qwenCodeVersion: resolvedCliVersion,
      startup,
      // The real long-running daemon keeps scheduled-task sessions resident
      // (keepalive) and reloads them on boot (rehydration). Off by default so
      // direct createServeApp embeds/tests don't spawn sessions.
      manageScheduledTaskSessions: opts.profile !== 'hosted-harness',
      currentSessionSchedulingAvailable: deps.bridge === undefined,
      fsFactory: routeFsFactory,
      primaryWorkspaceTrusted: trustedWorkspace,
      primaryRuntimeEnv,
      daemonEnv: daemonRuntimeBaseEnv,
      modelSelectionBaseEnv: getEnvironmentBeforeLoad() ?? daemonRuntimeBaseEnv,
      generatedUiModelEnv: snapshotGeneratedUiModelEnv(process.env),
      runtimePlatform: deps.runtimePlatform,
      daemonLog,
      getChannelWorkerSnapshot,
      getChannelWorkerSnapshots,
      getChannelRestoreFailures: () => channelRestoreFailures.list(),
      getChannelWorkerControl,
      isChannelControlDraining: () => channelControlDraining,
      isChannelControlInitializing: () =>
        channelWorkerManagerStarting !== undefined,
      setChannelWorkerSelection,
      stopChannelWorker,
      getChannelWebhookConfigSources,
      getChannelWebhookConfigVersion: () => channelWebhookConfigVersion,
      registerChannelWebhookConfigRefresh: (refresh) => {
        refreshChannelWebhookConfigs = refresh;
      },
      enqueueChannelWebhookTask: async (task) => {
        if (!channelWorkerManager) {
          throw new ChannelWebhookEnqueueError(
            'channel_worker_unavailable',
            'Channel worker is not running.',
          );
        }
        return channelWorkerManager.enqueueWebhookTask(task);
      },
      deliverChannelMessage: async (workspaceCwd, request) => {
        if (!channelWorkerManager) {
          throw new ChannelDeliveryError(
            'channel_worker_unavailable',
            'Channel worker is not running.',
          );
        }
        return channelWorkerManager.deliverChannelMessage(
          workspaceCwd,
          request,
        );
      },
      channelDeliveryAuthorizations,
      reloadChannelWorker,
      channelManagementService,
      getPerfSnapshot: () =>
        buildDaemonPerfSnapshot(
          currentDaemonEventLoopMonitor.snapshot(),
          promptQueueWaitStats,
          pipeStats,
        ),
      getMetricsSeries: () => metricsRing.snapshot(),
      modelRouteHealthTracker,
      getSlowRoutes: () => metricsRing.slowRoutesSnapshot(),
      getTurnTiming: () => metricsRing.turnTimingSnapshot(),
      getTotalSessionAdmissionSnapshot: totalSessionAdmission.snapshot,
      getLoadAdmissionSnapshot: () =>
        loadAdmissionMonitor?.snapshot() ??
        runtime.DISABLED_LOAD_ADMISSION_SNAPSHOT,
      getDiskSpaceSnapshot: diskSpace.getSnapshot,
      getHostMemorySnapshot: hostMemory.getSnapshot,
      ...(buildRuntimeGlobalLayersSnapshot !== undefined
        ? { globalLayersSnapshot: buildRuntimeGlobalLayersSnapshot }
        : {}),
      getHostResourceLimitsSnapshot: hostResources.getSnapshot,
      getChildHeapPolicySnapshot: () => managedChildHeapPolicy?.snapshot(),
      ...(childHeapPolicy
        ? {
            managedChildProcesses: {
              registry: processRegistry,
              policy: childHeapPolicy,
              ownsBridge: (candidate: AcpSessionBridge) =>
                runtimeBridges.includes(candidate),
            },
          }
        : {}),
      recordDaemonRequest: (durationMs, statusCode, route) =>
        metricsRing.recordRequest(durationMs, statusCode, route),
      inFlightTracker,
      workspace: workspaceService,
      worktreeRetentionInitialDelayMs:
        deps.worktreeRetentionInitialDelayMs ??
        runtime.DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS,
      // Reverse tool channel (#5626): the SAME registry wired into `bridge` above,
      // so the WS provider and the child-answering bridge share one sender map.
      clientMcpSenderRegistry,
      persistDisabledTools: persistDisabledToolsFn,
      persistDisabledSkills: persistDisabledSkillsFn,
      persistDisabledSkillsBatch: persistDisabledSkillsBatchFn,
      persistUserSkillsActivation: persistUserSkillsActivationFn,
      persistSetting: persistSettingFn,
      persistSettings: persistSettingsFn,
      getVoiceCacheVersion: () => daemonVoiceCacheVersion,
      sessionArtifactsPersistenceAvailable:
        sessionArtifactsPersistenceAvailableFromSettings(
          runtimeBootSettings?.merged,
        ),
      installAuthProvider: (req, assertGenerationOpen) =>
        withSettingsLock(
          boundWorkspace,
          async (): Promise<ServeAuthProviderInstallResult> => {
            assertGenerationOpen?.();
            const providers = await core.loadProviderInstallRuntime();
            const provider = providers.findProviderById(req.providerId);
            if (!provider) {
              throw new Error(`Unsupported auth provider: ${req.providerId}`);
            }
            const inputs = providers.buildProviderSetupInputs(req, provider);
            const fresh = loadSettingsForPersistence(boundWorkspace);
            const plan = providers.buildInstallPlan(
              provider,
              inputs,
              providers.getModelsForProviderProtocol(
                fresh.merged.modelProviders,
                inputs.protocol ?? provider.protocol,
                fresh.merged.providerProtocol,
              ),
              {
                authType: fresh.merged.security?.auth?.selectedType,
                id: fresh.merged.model?.name,
                baseUrl: fresh.merged.model?.baseUrl,
              },
            );
            const adapter =
              settingsRuntime.loadedSettingsAdapter.createLoadedSettingsAdapter(
                fresh,
              );
            const { getAuthTypeFromEnv } = await import(
              './support/utils/modelConfigUtils.js'
            );
            const hasConversationAuth =
              adapter.getValue('security.auth.selectedType') ||
              getAuthTypeFromEnv(primaryRuntimeEnv.effectiveEnv);
            await providers.applyProviderInstallPlan(plan, {
              settings: adapter,
              doRefreshAuth: false,
            });
            assertGenerationOpen?.();
            core.emitDaemonLog('Auth provider installed.', {
              'qwen-code.daemon.auth.provider_id': provider.id,
              'qwen-code.daemon.auth.auth_type': plan.authType,
            });
            const effectiveModelId =
              (adapter.getValue('model.name') as string | undefined) ??
              plan.modelSelection?.modelId;
            const effectiveBaseUrl =
              (adapter.getValue('model.baseUrl') as string | undefined) ??
              plan.modelSelection?.baseUrl ??
              inputs.baseUrl;
            return {
              v: 1,
              providerId: provider.id,
              providerLabel: provider.label,
              authType: plan.authType,
              ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
              ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
              message: !plan.modelSelection
                ? hasConversationAuth
                  ? 'Service models saved.'
                  : 'Service models saved. Configure a conversation model to start chatting.'
                : `Successfully configured ${provider.label}. Use /model to switch models.`,
            };
          },
        ),
    });
    idleReclaimerRef.current = app.locals['reclaimIdleAcp'] as
      | IdleAcpReclaimer
      | undefined;
    serveAppForRuntimeLifecycle.current = app;
    createdAppRef.current = app;
    // Start PR-refresh boot only after `app` is initialized so a fast dynamic
    // import resolution or a failed `createServeApp` can never hit `app`'s
    // temporal dead zone. Dynamic import on purpose: session-pr-refresh
    // statically pulls the SessionService chain (glob et al.), which the serve
    // fast-path bundle closure check forbids in this pre-listen root.
    const gen = ++sessionPrRefreshGeneration;
    if (opts.profile !== 'hosted-harness' && !pinnedExecutionSandbox) {
      const prRefreshBoot = import('./server/session-pr-refresh.js')
        .then(async (mod) => {
          if (gen !== sessionPrRefreshGeneration) return;
          // The module and the channel-config loader are async and loaded
          // once; the deps are rebuilt whenever the hosted channels change.
          // Building them only once would freeze the allowed set before the
          // channels commit at listen — this load usually wins that race — and
          // would never pick up a channel added later.
          let prWatchDeps:
            | import('./server/pr-watch-deps.js').PrWatchDeps
            | undefined;
          let prWatchHostsSignature: string | undefined;
          let prWatchBuildResolved = false;
          let prWatchSources:
            | Omit<
                import('./server/pr-watch-deps.js').PrWatchDepsSources,
                'hostedGithubChannels' | 'subscription' | 'wakeDormant'
              >
            | undefined;
          let createPrWatchDeps:
            | typeof import('./server/pr-watch-deps.js').createPrWatchDeps
            | undefined;
          let releaseOwnedPrWatch:
            | typeof import('./server/pr-watch-store.js').releaseOwnedPrWatch
            | undefined;
          let readHostedGithubChannels:
            | (() => ReadonlyArray<
                import('./server/pr-watch-config.js').HostedGithubChannel
              >)
            | undefined;
          let resolvePrWatchSubscription:
            | typeof import('./server/pr-watch-config.js').resolvePrWatchSubscription
            | undefined;
          let prWatchChannelsSignature:
            | typeof import('./server/pr-watch-config.js').prWatchChannelsSignature
            | undefined;
          let prWatchConfigReloader:
            | import('./server/pr-watch-config-reload.js').SessionPrWatchConfigReloader
            | undefined;
          const resolvePrWatchDeps = () => {
            if (
              !createPrWatchDeps ||
              !prWatchSources ||
              !readHostedGithubChannels ||
              !resolvePrWatchSubscription ||
              !prWatchChannelsSignature
            ) {
              return undefined;
            }
            const liveConfig = prWatchConfigReloader?.getCurrent();
            const activePrWatchConfig =
              liveConfig?.config ?? sessionPrWatchConfig;
            const channels = readHostedGithubChannels();
            const signature = `${prWatchChannelsSignature(channels)}\0${liveConfig?.signature ?? ''}`;
            if (prWatchBuildResolved && signature === prWatchHostsSignature) {
              return prWatchDeps;
            }
            prWatchBuildResolved = true;
            prWatchHostsSignature = signature;
            const subscription = resolvePrWatchSubscription(
              activePrWatchConfig,
              channels,
              (message) => daemonLog.warn(message),
            );
            const previousWatchDir = prWatchDeps?.watch.watchDir;
            prWatchDeps = createPrWatchDeps({
              ...prWatchSources,
              wakeDormant: activePrWatchConfig.wakeDormant,
              subscription,
              hostedGithubChannels: () => channels,
              autofixPr: autofixPrConfig,
              autofixGate: autofixConcurrencyGate,
              repairModelRouter: prRepairModelRouter,
              ...(prWatchDeps?.autofixCentralDriver
                ? { autofixCentralDriver: prWatchDeps.autofixCentralDriver }
                : {}),
              ...(prWatchDeps ? { locks: prWatchDeps.watch.locks } : {}),
            });
            if (
              previousWatchDir &&
              previousWatchDir !== prWatchDeps.watch.watchDir
            ) {
              void releaseOwnedPrWatch?.(
                previousWatchDir,
                () => prWatchDeps?.watch.watchDir !== previousWatchDir,
              ).catch((error) => {
                daemonLog.warn(
                  'PR watch: failed to release previous watch dir',
                  { watchDir: previousWatchDir, error: String(error) },
                );
              });
            }
            return prWatchDeps;
          };
          const prWatchDepsReady = (async () => {
            try {
              const [
                depsMod,
                storeMod,
                webhookRuntime,
                settingsRuntime,
                configMod,
                configReloadMod,
                auditBridgeMod,
              ] = await Promise.all([
                import('./server/pr-watch-deps.js'),
                import('./server/pr-watch-store.js'),
                loadChannelWebhookConfigRuntime(),
                loadSettingsRuntimeModules(),
                import('./server/pr-watch-config.js'),
                import('./server/pr-watch-config-reload.js'),
                import('./server/autofix-fleet-audit-bridge.js'),
              ]);
              if (gen !== sessionPrRefreshGeneration) return;
              autofixFleetAuditHooks =
                auditBridgeMod.createAutofixFleetAuditRouteDeps({
                  workspaceRegistry,
                  getCentralDriver: () =>
                    resolvePrWatchDeps()?.autofixCentralDriver,
                });
              createPrWatchDeps = depsMod.createPrWatchDeps;
              releaseOwnedPrWatch = storeMod.releaseOwnedPrWatch;
              const listPrWatchDiagnostics = storeMod.listPrWatchDiagnostics;
              getPrWatchDiagnosticsSnapshot = () => {
                const watchDir = resolvePrWatchDeps()?.watch.watchDir;
                if (!watchDir) return undefined;
                return listPrWatchDiagnostics(watchDir);
              };
              resolvePrWatchSubscription = configMod.resolvePrWatchSubscription;
              prWatchChannelsSignature = configMod.prWatchChannelsSignature;
              prWatchConfigReloader =
                configReloadMod.createSessionPrWatchConfigReloader({
                  initialConfig: sessionPrWatchConfig,
                  env: daemonRuntimeBaseEnv,
                  log: (message) => daemonLog.warn(message),
                });
              const resolveChannelWatchHost =
                depsMod.resolveGithubChannelWatchHost;
              prWatchSources = {
                workspaceRegistry,
                strictVerifier: opts.strictVerifier,
                strictVerifierEnv: daemonRuntimeBaseEnv,
                language: sessionPrWatchLanguage,
                ...(deps.managedLocalWeb
                  ? {
                      uiWatchDirOptions:
                        depsMod.resolveManagedLocalPrWatchUiDirOptions(
                          deps.managedLocalWeb,
                        ),
                    }
                  : {}),
                archiveCoordinator: () =>
                  (
                    app.locals as {
                      sessionArchiveCoordinator?: SessionArchiveCoordinator;
                    }
                  ).sessionArchiveCoordinator,
                conversationRuntimeActivity: () =>
                  (
                    app.locals as {
                      conversationRuntimeActivity?: ConversationRuntimeActivityGate;
                    }
                  ).conversationRuntimeActivity,
                restore: async (input) => {
                  const admission = (
                    app.locals as {
                      requestedSessionIdAdmission?: RequestedSessionIdAdmission;
                    }
                  ).requestedSessionIdAdmission;
                  if (!admission) {
                    throw new Error('PR watch: no session-id admission');
                  }
                  const restoreMod = await import(
                    './server/session-restore.js'
                  );
                  return restoreMod.restoreSessionCore({
                    action: 'resume',
                    ...input,
                    requestedSessionIdAdmission: admission,
                    assertRuntimeGenerationOpen: () =>
                      input.runtime.generationGuard?.assertOpen(),
                    daemonLog,
                    materializeLiveConversationDirectory: (
                      app.locals as {
                        materializeLiveConversationDirectory?: (
                          sessionId: string,
                        ) => Promise<string>;
                      }
                    ).materializeLiveConversationDirectory,
                    historyPageSize: undefined,
                    liveReplayMode: undefined,
                    compactedReplayMode: undefined,
                    clientId: undefined,
                    approvalMode: undefined,
                    restoreSource: {},
                    isCancelled: () => false,
                  });
                },
                daemonLog,
                log: (message) => daemonLog.warn(message),
                ...(opts.promptDeadlineMs !== undefined
                  ? { promptDeadlineMs: opts.promptDeadlineMs }
                  : {}),
              };
              readHostedGithubChannels = () => {
                const channels: Array<
                  import('./server/pr-watch-config.js').HostedGithubChannel
                > = [];
                const runtimes = workspaceRegistry.listAll();
                for (const group of channelWorkspaceGroups ?? []) {
                  const runtime = runtimes.find(
                    (candidate) =>
                      candidate.workspaceCwd === group.workspaceCwd,
                  );
                  if (!runtime) continue;
                  let merged: Record<string, unknown>;
                  try {
                    const settings = settingsRuntime.settings.loadSettings(
                      group.workspaceCwd,
                      {
                        skipLoadEnvironment: true,
                        skipWorkspaceSettings: !runtime.trusted,
                        workspaceTrusted: runtime.trusted,
                        // Polling must not reload workspace .env or reset malformed JSON.
                        // Preserve malformed workspace settings for local repair.
                        preserveInvalidWorkspaceSettings: true,
                      },
                    );
                    merged = webhookRuntime.loadChannelsConfig(
                      group.workspaceCwd,
                      settings,
                    );
                  } catch {
                    continue;
                  }
                  const selected =
                    group.selection.mode === 'all'
                      ? undefined
                      : new Set(group.selection.names);
                  for (const [name, entry] of Object.entries(merged)) {
                    if (selected && !selected.has(name)) continue;
                    if (!entry || typeof entry !== 'object') continue;
                    const config = entry as Record<string, unknown>;
                    if (config['type'] !== 'github') continue;
                    const host = resolveChannelWatchHost(config['baseUrl']);
                    if (host === undefined) continue;
                    channels.push({
                      name,
                      host,
                      prWatchEvents: config['prWatchEvents'],
                      boundSessionActions: config['boundSessionActions'],
                      deliverToBoundSessions: config['deliverToBoundSessions'],
                    });
                  }
                }
                return channels;
              };
              warnPrWatchWithoutTimer = () => {
                if (sessionPrRefreshTimer) {
                  warnPrWatchWithoutTimer = undefined;
                  return;
                }
                let deps: ReturnType<typeof resolvePrWatchDeps>;
                try {
                  deps = resolvePrWatchDeps();
                } catch (error) {
                  daemonLog.warn(
                    `PR watch deps unavailable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                  warnPrWatchWithoutTimer = undefined;
                  return;
                }
                if (!deps?.drainEnabled) {
                  if ((channelWorkspaceGroups?.length ?? 0) > 0) {
                    warnPrWatchWithoutTimer = undefined;
                  }
                  return;
                }
                warnPrWatchWithoutTimer = undefined;
                daemonLog.warn(
                  'PR watch: an effective subscription exists but the session PR refresh timer is not running (QWEN_SESSION_PR_REFRESH_MINUTES=0); no PR-state transition will be observed.',
                );
              };
              warnPrWatchWithoutTimer();
            } catch (error) {
              daemonLog.warn(
                `PR watch deps unavailable: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          })();
          sessionPrRefreshTimer = mod.startSessionPrRefreshTimer({
            workspaceRegistry,
            observePrs: (
              app.locals['daemonInbox'] as
                | import('./inbox/collector.js').DaemonInbox
                | undefined
            )?.observePrs,
            daemonLog,
            trackBackgroundTask: (name) => inFlightTracker.trackTask(name),
            getArchiveCoordinator: () =>
              app.locals['sessionArchiveCoordinator'] as
                | SessionArchiveCoordinator
                | undefined,
            getPrWatchDeps: () => resolvePrWatchDeps()?.watch,
            getPrDrainDeps: () => {
              const w = resolvePrWatchDeps();
              return w?.drainEnabled ? w.drain : undefined;
            },
          });
          const handle = sessionPrRefreshTimer;
          stopPrWatchOnShutdown = handle ? () => handle.stopWatch() : undefined;
          await mod.installSessionPrRefreshLocals(app.locals, {
            getTimer: () => sessionPrRefreshTimer,
            handle,
            daemonLog,
            depsReady: prWatchDepsReady,
            isCurrentGeneration: () => gen === sessionPrRefreshGeneration,
          });
        })
        .catch((error) => {
          if (gen === sessionPrRefreshGeneration) {
            app.locals['sessionPrRefreshBoot'] = undefined;
            app.locals['sessionPrRefreshBound'] = undefined;
          }
          daemonLog.warn(
            `session-pr-refresh load failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      app.locals['sessionPrRefreshBoot'] = prRefreshBoot;
    }
    if (opts.profile !== 'hosted-harness' && !pinnedExecutionSandbox) {
      runtime.attachHousekeeping(
        app,
        serveAppLifecycle,
        workspaceRegistry,
        settingsRuntime.settings.loadSettings,
        opts.openaiLoggingDir,
        buildRuntimeGlobalLayersSnapshot,
      );
    }
    invalidatePrimaryServeFeaturesCache =
      (
        app.locals as {
          invalidateServeFeaturesCache?: () => void;
        }
      ).invalidateServeFeaturesCache ?? invalidatePrimaryServeFeaturesCache;
    getServerVoiceCacheVersion =
      (
        app.locals as {
          getVoiceCacheVersion?: () => number;
        }
      ).getVoiceCacheVersion ?? getServerVoiceCacheVersion;
    // Park the sub-session launcher's stop on app.locals so the close handler
    // can flip it off before tearing down the bridge it spawns into (symmetric
    // with stopScheduledTaskKeepalive). Defensive: a launch during drain would
    // otherwise just fail its spawnOrAttach against the shutting-down bridge.
    (
      app.locals as { subSessionStoppers?: Array<() => void | Promise<void>> }
    ).subSessionStoppers = subSessionStoppers;
    // `POST /session/:id/sub-sessions` runs a person's send on the launcher of
    // the caller's workspace.
    (
      app.locals as {
        subSessionLauncherFor?: typeof subSessionWorkspaces.getLauncher;
      }
    ).subSessionLauncherFor = subSessionWorkspaces.getLauncher;
    subSessionStoppers.push(subSessionLauncher.stop);
    if (workspaceTrustHotReloadAvailable) {
      const [
        { createWorkspaceTrustReconciler },
        { createDaemonTrustPolicyMonitor },
      ] = await Promise.all([
        import('./workspace-trust-reconciler.js'),
        import('./support/config/daemon-trust-policy-monitor.js'),
      ]);
      const materializationFor = (
        entry: import('./workspace-registry.js').WorkspaceEntry,
        snapshot: DaemonTrustPolicySnapshot,
        decision: DaemonWorkspaceTrustDecision,
      ): { key: string; boundWorkspaces: readonly string[] } => {
        const boundWorkspaces =
          !pinnedExecutionSandbox && entry.primary && decision.targetTrusted
            ? runtime.resolveBoundWorkspacesFromIdeEnv(
                entry.workspaceCwd,
                undefined,
                (workspace: string, index: number) =>
                  index === 0 ||
                  trustPolicy.evaluateDaemonWorkspaceTrust(snapshot, workspace)
                    .targetTrusted,
              )
            : [entry.workspaceCwd];
        return {
          key: JSON.stringify({
            trusted: decision.targetTrusted,
            boundWorkspaces: [...boundWorkspaces].sort(),
          }),
          boundWorkspaces,
        };
      };
      const acpHandle = () =>
        app.locals?.['acpHandle'] as AcpHttpHandle | undefined;
      const trustReconciler = createWorkspaceTrustReconciler({
        registry: workspaceRegistry,
        isStandbyBoundWorkspace: (cwd) =>
          standbyBindStateRef?.isBoundWorkspaceCwd(cwd) === true,
        readLatestSnapshot: async () =>
          (await readWorkflowTrustAdmission()).snapshot,
        materializationKey: ({ entry, snapshot, decision }) =>
          materializationFor(entry, snapshot, decision).key,
        isTrustDecrease: ({
          runtime: current,
          nextMaterialization,
          decision,
        }) => {
          if (current.trusted && !decision.targetTrusted) return true;
          if (!current.primary || !current.trusted) return false;
          try {
            const previous = JSON.parse(
              current.trustMaterialization ?? '{}',
            ) as {
              boundWorkspaces?: unknown;
            };
            const next = JSON.parse(nextMaterialization) as {
              boundWorkspaces?: unknown;
            };
            if (
              !Array.isArray(previous.boundWorkspaces) ||
              !Array.isArray(next.boundWorkspaces)
            ) {
              return true;
            }
            const nextRoots = new Set(
              next.boundWorkspaces.filter(
                (value): value is string => typeof value === 'string',
              ),
            );
            return previous.boundWorkspaces.some(
              (value) => typeof value !== 'string' || !nextRoots.has(value),
            );
          } catch {
            return true;
          }
        },
        buildRuntime: async ({
          entry,
          trusted,
          snapshot,
          decision,
          generationGuard,
        }) => {
          const materialized = materializationFor(
            entry,
            snapshot,
            trusted === decision.targetTrusted
              ? decision
              : { ...decision, targetTrusted: trusted },
          );
          return createDynamicWorkspaceRuntime(entry.workspaceCwd, {
            trusted,
            snapshot,
            decision,
            generationGuard,
            primary: entry.primary,
            removable: entry.removable,
            startup: entry.startup,
            displayName: entry.displayName,
            registrationIds: entry.registrationIds,
            boundWorkspaces: materialized.boundWorkspaces,
            trustMaterialization: materialized.key,
          });
        },
        drainRuntime: async (runtimeToDrain) => {
          const invalidateSkillsConfigStatus = app.locals[
            'invalidateSkillsConfigStatus'
          ] as (workspaceCwd: string) => void;
          invalidateSkillsConfigStatus(runtimeToDrain.workspaceCwd);
          workspaceRuntimeRemoval.beginDrain(runtimeToDrain);
          acpHandle()?.beginWorkspaceDrain(runtimeToDrain.workspaceId);
        },
        disposeRuntime: async (runtimeToDispose, reason) => {
          const errors: unknown[] = [];
          try {
            await workspaceRuntimeRemoval.disposeRuntime(
              runtimeToDispose,
              reason,
            );
          } catch (error) {
            errors.push(error);
          }
          try {
            const handle = acpHandle();
            if (!runtimeToDispose.primary) {
              handle?.commitWorkspaceRemoval(runtimeToDispose.workspaceId);
            }
            handle?.disposeWorkspace(runtimeToDispose.workspaceId);
            const deadline = Date.now() + 1000;
            while (
              (handle?.getWorkspaceActivity(runtimeToDispose.workspaceId)
                .memoryTasks ?? 0) > 0 &&
              Date.now() < deadline
            ) {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            if (
              (handle?.getWorkspaceActivity(runtimeToDispose.workspaceId)
                .memoryTasks ?? 0) > 0
            ) {
              throw new Error(
                'Workspace memory tasks did not stop after runtime disposal.',
              );
            }
          } catch (error) {
            errors.push(error);
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1) {
            throw new AggregateError(
              errors,
              'Workspace runtime and ACP cleanup failed.',
            );
          }
        },
        runtimeActivated: async (runtimeAdded) => {
          workspaceRuntimeRemoval.cancelDrain(runtimeAdded);
          acpHandle()?.cancelWorkspaceDrain(runtimeAdded.workspaceId);
          if (runtimeAdded.primary) {
            bridgeRef = runtimeAdded.bridge;
            invalidatePrimaryServeFeaturesCache();
          }
          await workspaceRuntimeRemoval.runtimeAdded(runtimeAdded);
        },
        onHistoryIncomplete: (entry) => {
          daemonLog.warn(
            'snapshot consumer history is incomplete: worktree snapshot anchors are preserved instead of reclaimed, and trust increases are not applied.',
            { workspace: entry.workspaceCwd },
          );
        },
        onError: (entry, error) => {
          daemonLog.error(
            `workspace trust reconciliation failed for ${entry.workspaceCwd}`,
            error instanceof Error ? error : null,
          );
        },
      });
      const trustMonitor = createDaemonTrustPolicyMonitor({
        onSnapshot: (snapshot) => {
          latestTrustPolicySnapshot = snapshot;
          publishedWorkflowTrustPolicy = {
            publication: publishedWorkflowTrustPolicy.publication + 1,
            snapshot,
          };
          workflowTrustAdmissions.set(snapshot, {
            publication: publishedWorkflowTrustPolicy.publication,
            snapshot,
          });
          return runWorkspaceTrustOperation(() =>
            trustReconciler.reconcile(snapshot),
          );
        },
        onError: (error) => {
          publishedWorkflowTrustPolicy = {
            publication: publishedWorkflowTrustPolicy.publication + 1,
          };
          daemonLog.error(
            'workspace trust policy monitor failed',
            error instanceof Error ? error : null,
          );
        },
      });
      (
        app.locals as {
          stopTrustPolicyMonitor?: () => void;
          requestTrustReconcile?: () => Promise<void>;
          waitForTrustPolicyIdle?: () => Promise<void>;
        }
      ).stopTrustPolicyMonitor = () => trustMonitor.stop();
      (
        app.locals as {
          requestTrustReconcile?: () => Promise<void>;
        }
      ).requestTrustReconcile = () => trustMonitor.requestReconcile('manual');
      (
        app.locals as {
          waitForTrustPolicyIdle?: () => Promise<void>;
        }
      ).waitForTrustPolicyIdle = () =>
        runWorkspaceTrustOperation(async () => undefined);
      await trustMonitor.start();
    }
    const activePrimaryBridge =
      workspaceRegistry.primaryEntry.current?.runtime.bridge;
    bridgeRef = activePrimaryBridge;
    return { app, bridge: activePrimaryBridge };
  };

  if (deps.bridge) {
    const runtime = await buildRuntime().catch(async (error) => {
      await historyOwners.beforeListen();
      throw error;
    });
    runtimeAppForCleanup = runtime.app;
    bridgeRef = runtime.bridge;
    if (!opts.channelSelection) {
      runtimeApp = runtime.app;
      runtimeStartupSettled = true;
      markRuntimeReady();
    }
  }

  cliVersion ??= await cliVersionPromise;

  let bootstrapPrimaryTrusted: Promise<boolean> | undefined;
  const resolveBootstrapPrimaryTrusted = (): Promise<boolean> =>
    (bootstrapPrimaryTrusted ??= Promise.all([
      loadSettingsRuntimeModules(),
      import('./support/config/daemon-trust-policy.js'),
    ])
      .then(async ([settingsRuntime, trustPolicy]) => {
        const { trustedWorkspace } = await readBootWorkspaceTrust(
          settingsRuntime,
          trustPolicy,
        );
        return trustedWorkspace;
      })
      .catch(() => false));
  bootstrapApp = createBootstrapServeApp({
    opts,
    primaryOriginBoot,
    getPort: () => actualPort,
    boundWorkspace,
    startup,
    daemonLog,
    qwenCodeVersion: cliVersion,
    sessionShellCommandEnabled,
    sessionArtifactsPersistenceAvailable,
    executionSandboxEnabled: Boolean(pinnedExecutionSandbox),
    workspaceRuntimeAvailable:
      deps.bridge === undefined ||
      typeof deps.bridge.getWorkspaceRuntimeLifecycleSnapshot === 'function',
    currentSessionSchedulingAvailable: false,
    getWorkspaceGenerationOptionsAvailable: async () => {
      if (deps.bridge && !deps.bridge.generateWorkspaceContent) return false;
      return await resolveBootstrapPrimaryTrusted();
    },
    getPrimaryWorkspaceTrusted: resolveBootstrapPrimaryTrusted,
    permissionPolicy,
    multiWorkspaceCapabilitiesRequireRuntime: workspaceInputs.length > 1,
    getRuntimeError: () => runtimeStartupError,
    getChannelWorkerSnapshot,
    getChannelWorkerSnapshots,
    getChannelRestoreFailures: () => channelRestoreFailures.list(),
    getDiskSpaceSnapshot: diskSpace.getSnapshot,
    getHostMemorySnapshot: hostMemory.getSnapshot,
    getHostResourceLimitsSnapshot: hostResources.getSnapshot,
    hostCapabilities: getHostCapabilities(),
    remoteOAuth: remoteOAuthRuntime,
    onHealthServed: deferRuntimeUntilFirstHealth
      ? () => startRuntimeAfterHealth?.()
      : undefined,
  });
  const waitForDeferredRuntimeRoutes =
    deferRuntimeUntilFirstHealth || opts.standbyOnly === true;
  const deferredChannelWebhookAuth = waitForDeferredRuntimeRoutes
    ? createDeferredChannelWebhookAuth(
        resolveChannelWebhookConfigSource,
        loadChannelWebhookConfigRuntime,
        daemonLog,
      )
    : undefined;
  const app =
    runtimeApp ??
    createDelegatingServeApp(bootstrapApp, () => runtimeApp, {
      waitForDeferredRuntimeRoutes,
      startRuntime: () => startRuntimeForRequest?.() ?? false,
      runtimeReady,
      authenticateDeferredRuntimeRequest: bearerAuth(
        remoteOAuthRuntime?.createCredentials(opts.token) ?? opts.token,
      ),
      authenticateDeferredChannelWebhookRequest: deferredChannelWebhookAuth,
      // The runtime app serves these before bearerAuth; a browser navigation
      // cannot attach the bearer header, so the cold gate must let them
      // through (and start the runtime) exactly like the warm app would.
      // Dynamic import keeps web-shell-static out of the serve fast-path
      // static closure (see the import-boundary guards in fast-path.test.ts).
      // Agent Host transport routes authenticate with their own scoped
      // credential on the mounted route; during a coordinator restart the
      // bearer gate would answer a 401 the Host could misread as revocation,
      // so those requests instead wait for the runtime like the warm path.
      isPreAuthRequest: async (req) => {
        if (
          req.path.startsWith('/agent-hosts/') ||
          isRemoteOAuthPreAuthPath(req.path)
        ) {
          return true;
        }
        if (!webShellMounted) {
          return false;
        }
        const webShellStatic = await import('./web-shell-static.js');
        return webShellStatic.isPreAuthWebShellRequest(req);
      },
    });

  // Node's `app.listen()` wants the unbracketed IPv6 literal (`::1`) but
  // operators conventionally type `[::1]` (or copy/paste from URLs that
  // need the brackets to disambiguate the port). Strip brackets at
  // bind-time, keep them for the printed URL — without this fixup
  // `qwen serve --hostname [::1]` would pass the loopback/token check
  // and then fail to start with ENOTFOUND.
  //
  // Only accept *pure* bracketed forms: `[…]` with no trailing `:port`
  // suffix. `[2001:db8::1]:8080` is operator-error (port goes through
  // `--port`, not the hostname) — fail loudly with a useful error
  // instead of silently stripping to a malformed `2001:db8::1]:8080`.
  const listenHostname = normalizeServeListenHostname(opts.hostname);

  // Validate maxConnections BEFORE binding so a typo fails the
  // promise instead of escaping as an uncaught exception inside the
  // listen callback (which fires from the `listening` event after the
  // outer promise has already resolved). Silent fail-OPEN on NaN /
  // negative would weaken the DoS/FD-exhaustion guard the cap exists
  // for.
  validateServeConnectionCaps(opts);

  let channelValidationSettingsRuntime:
    | Awaited<ReturnType<typeof loadSettingsRuntimeModules>>
    | undefined;
  let channelValidationTrustPolicy:
    | typeof import('./support/config/daemon-trust-policy.js')
    | undefined;
  let channelValidationTrustSnapshot: DaemonTrustPolicySnapshot | undefined;
  const resolveChannelWorkspaceGroupsAtListen = ():
    | {
        groups: readonly ChannelWorkspaceGroup[];
        skipped: readonly ChannelWorkspaceGroupingSkip[];
      }
    | undefined => {
    const validationSettingsRuntime = channelValidationSettingsRuntime;
    if (
      !opts.channelSelection ||
      !validationSettingsRuntime ||
      !channelRuntime
    ) {
      return undefined;
    }
    const registry = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
      'workspaceRegistry'
    ] as WorkspaceRegistry | undefined;
    const resolveRuntime = (workspaceCwd: string) => {
      const runtime = registry?.getByWorkspaceCwd(workspaceCwd);
      if (registry && !runtime) {
        throw Object.assign(
          new Error(`Workspace "${workspaceCwd}" is unavailable.`),
          { code: 'workspace_unavailable' },
        );
      }
      return runtime;
    };
    const resolveTrusted = (
      workspaceCwd: string,
      primary: boolean,
      runtime: WorkspaceRuntime | undefined,
    ): boolean => {
      if (runtime) return runtime.trusted;
      if (primary && deps.trustedWorkspace !== undefined) {
        return deps.trustedWorkspace;
      }
      if (!channelValidationTrustPolicy || !channelValidationTrustSnapshot) {
        return false;
      }
      return channelValidationTrustPolicy.evaluateDaemonWorkspaceTrust(
        channelValidationTrustSnapshot,
        workspaceCwd,
      ).targetTrusted;
    };
    const settingsByWorkspace = new Map<
      string,
      ReturnType<SettingsRuntime['loadSettings']>
    >();
    if (workspaceInputs.length === 1) {
      const workspace = workspaceInputs[0]!;
      const runtime = resolveRuntime(workspace.cwd);
      const trusted = resolveTrusted(workspace.cwd, true, runtime);
      if (!trusted) {
        throw Object.assign(
          new Error(
            `Primary workspace "${workspace.cwd}" is not trusted; cannot host channels.`,
          ),
          { code: 'untrusted_workspace' },
        );
      }
      const effectiveEnv = runtime
        ? workspaceRuntimeEffectiveEnv(runtime, daemonRuntimeBaseEnv)
        : buildExcludedRuntimeEnvironment(
            validationSettingsRuntime.environment,
            validationSettingsRuntime.settings.loadSettings(workspace.cwd, {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: false,
              workspaceTrusted: true,
            }).merged,
            workspace.cwd,
            trusted,
          ).effectiveEnv;
      channelWebhookEnvByWorkspace.set(workspace.cwd, effectiveEnv);
      return undefined;
    }
    const channelWorkspaces = workspaceInputs.filter(
      (workspace) => !readSshWorkspace(workspace.cwd),
    );
    const validationGlobalLayersSnapshot =
      channelWorkspaces.length > 1
        ? validationSettingsRuntime.settings.readGlobalSettingsLayersSnapshot?.()
        : undefined;
    const workspaces = channelWorkspaces.map((workspace, index) => {
      const runtime = resolveRuntime(workspace.cwd);
      const trusted = resolveTrusted(workspace.cwd, index === 0, runtime);
      const settings = validationSettingsRuntime.settings.loadSettings(
        workspace.cwd,
        {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: !trusted,
          workspaceTrusted: trusted,
          ...(validationGlobalLayersSnapshot !== undefined
            ? { globalLayersSnapshot: validationGlobalLayersSnapshot }
            : {}),
        },
      );
      settingsByWorkspace.set(workspace.cwd, settings);
      channelWebhookEnvByWorkspace.set(
        workspace.cwd,
        runtime
          ? workspaceRuntimeEffectiveEnv(runtime, daemonRuntimeBaseEnv)
          : buildExcludedRuntimeEnvironment(
              validationSettingsRuntime.environment,
              settings.merged,
              workspace.cwd,
              trusted,
            ).effectiveEnv,
      );
      return {
        workspaceCwd: workspace.cwd,
        primary: runtime?.primary ?? index === 0,
        trusted,
      };
    });
    const grouping = resolveChannelWorkspaceGroups({
      workspaces,
      selection: opts.channelSelection,
      loadChannelsConfig: (cwd) => {
        const settings = settingsByWorkspace.get(cwd);
        if (!settings) return {};
        return channelRuntime!.loadChannelsConfig(cwd, settings);
      },
      preferredOwners: channelOwnerHints,
      tolerant: channelStartupTolerantNames,
    });
    if (!grouping.ok) {
      throw Object.assign(new Error(grouping.error.message), {
        code: grouping.error.code,
        ...(grouping.error.channel ? { channel: grouping.error.channel } : {}),
      });
    }
    // A selection that owns more workspaces than channel control supports
    // still fails loudly through assertChannelControlWorkspaceCapacity; the
    // restore is dropped whole rather than silently hosting a subset.
    return { groups: grouping.groups, skipped: grouping.skipped ?? [] };
  };

  if (opts.channelSelection) {
    try {
      channelValidationSettingsRuntime = await loadSettingsRuntimeModules();
      channelValidationTrustPolicy = await import(
        './support/config/daemon-trust-policy.js'
      );
      channelValidationTrustSnapshot =
        await channelValidationTrustPolicy.readDaemonTrustPolicySnapshot();
      if (
        opts.channelSelection.mode === 'names' &&
        workspaceInputs.length > MAX_CHANNEL_CONTROL_WORKSPACES
      ) {
        const resolved = resolveChannelWorkspaceGroupsAtListen();
        assertChannelControlWorkspaceCapacity(
          resolved?.groups.map((group) => group.workspaceCwd) ?? [],
        );
      }
      reserveChannelServicePidfile(opts.channelSelection);
    } catch (error) {
      if (!channelSelectionFromSettings) throw error;
      if (
        error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === 'channel_service_conflict' &&
        !(error as { starting?: unknown }).starting
      ) {
        channelHostingDeclinedByConflict = true;
        channelDeclineReason = sanitizeLogText(
          redactLogCredentials(
            error instanceof Error ? error.message : String(error),
          ),
          512,
        );
      }
      removeCurrentServePidfile();
      opts.channelSelection = undefined;
      reportConfiguredChannelStartupFailure(error);
    }
  }

  return await new Promise<RunHandle>((resolve, reject) => {
    // When TLS is configured, wrap the Express app in an HTTPS listener
    // (`https.Server extends http.Server`, so everything downstream —
    // `server.maxConnections`, `server.address()`, `attachServer(server)`,
    // graceful close — is unchanged). Plain HTTP uses the same explicitly
    // lifecycle-bound server shape.
    let closeHost: (() => Promise<void>) | undefined;
    const onListening = (error?: Error) => {
      // Error handling (retry/reject) is owned by tryListen's
      // server.once('error') handler.
      if (error) return;

      startup.listenerReadyAt = new Date().toISOString();
      startup.processToListenMs = Math.round(process.uptime() * 1000);
      startup.runQwenServeToListenMs = Math.round(
        performance.now() - runStartedAt,
      );
      profileCheckpoint('serve_listener_ready');
      finalizeStartupProfile(`serve-${process.pid}`);

      // Listener-level connection cap, set inside the listen callback after
      // Node has opened the underlying `Server`. Each session's `EventBus`
      // already refuses to admit more than `DEFAULT_MAX_SUBSCRIBERS` (64), but
      // an attacker can still open *connections* that never finish
      // their headers, never reach the bus, and just sit consuming
      // socket descriptors. The default of 256 leaves room for many
      // sessions × many legitimate clients while keeping the FD count
      // bounded; operators with high-concurrency deployments raise it
      // via `--max-connections`.
      //
      // `0` and `Infinity` are operator-visible
      // "disable the cap" sentinels — but on Node 22 setting
      // `server.maxConnections = 0` causes the listener to refuse
      // EVERY connection (verified on v22.15.0: every fetch fails
      // with `SocketError: other side closed`). Treat 0 / Infinity
      // as "leave the property unset" so the documented disable
      // path actually disables instead of silently bricking the
      // daemon. NaN / negative are rejected upstream so
      // they never reach here.
      const cap = opts.maxConnections ?? 256;
      if (!hostedHarnessPullMode && cap > 0 && Number.isFinite(cap)) {
        server.maxConnections = cap;
      }
      // else: leave unset (Node's default = unlimited at this layer).
      const addr = hostedHarnessPullMode ? null : server.address();
      actualPort = hostedHarnessPullMode
        ? 0
        : typeof addr === 'object' && addr
          ? addr.port
          : opts.port;
      daemonLog.setPort(actualPort);
      const scheme = tlsOptions ? 'https' : 'http';
      const url = hostedHarnessPullMode
        ? ''
        : `${scheme}://${formatHostForUrl(optsIn.hostname)}:${actualPort}`;
      const liveRuntimeBaseDir = path.dirname(daemonLogBaseDir);
      const liveDiscoveryOwners: Array<{
        runtimeBaseDir: string;
        instanceNonce: string;
        pid: number;
      }> = [];
      const rememberLiveDiscoveryOwner = (owner: {
        runtimeBaseDir: string;
        instanceNonce: string;
        pid: number;
      }): void => {
        if (
          liveDiscoveryOwners.some(
            (candidate) =>
              candidate.runtimeBaseDir === owner.runtimeBaseDir &&
              candidate.instanceNonce === owner.instanceNonce &&
              candidate.pid === owner.pid,
          )
        ) {
          return;
        }
        liveDiscoveryOwners.push(owner);
      };
      let liveDiscoveryPublish: Promise<void> | undefined;
      let liveDiscoveryRetryTimer: NodeJS.Timeout | undefined;
      let liveDiscoveryRetryTask: Promise<void> | undefined;
      let liveDiscoveryBootRetryApp: Application | undefined;
      let liveDiscoveryEnabled = false;
      let liveDiscoveryShuttingDown = false;
      let liveDiscoveryToggle: Promise<void> = Promise.resolve();
      let attemptPendingLiveDiscovery: (() => Promise<void>) | undefined;
      const pendingLiveDiscoveryBaseDirs = new Set<string>();
      const warnedLiveDiscoveryOwners = new Set<string>();
      let warnedLiveDiscoveryBootFailure = false;
      const liveDiscoveryFailureState = {
        pendingBaseDirs: pendingLiveDiscoveryBaseDirs,
        warnedOwners: warnedLiveDiscoveryOwners,
        warnedConfigurationFailure: false,
      };
      const liveDiscoveryRetryDelayMs =
        deps.liveDiscoveryRetryDelayMs !== undefined &&
        Number.isFinite(deps.liveDiscoveryRetryDelayMs) &&
        deps.liveDiscoveryRetryDelayMs >= 10
          ? Math.min(deps.liveDiscoveryRetryDelayMs, 60_000)
          : DEFAULT_LIVE_DISCOVERY_RETRY_MS;
      const scheduleLiveDiscoveryRetry = (): void => {
        if (
          liveDiscoveryShuttingDown ||
          !liveDiscoveryEnabled ||
          liveDiscoveryRetryTimer ||
          liveDiscoveryRetryTask ||
          (!liveDiscoveryBootRetryApp &&
            (pendingLiveDiscoveryBaseDirs.size === 0 ||
              !attemptPendingLiveDiscovery))
        ) {
          return;
        }
        liveDiscoveryRetryTimer = setTimeout(() => {
          liveDiscoveryRetryTimer = undefined;
          if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) {
            return;
          }
          const retryApp = liveDiscoveryBootRetryApp;
          liveDiscoveryBootRetryApp = undefined;
          const retryOperation = retryApp
            ? publishLiveDiscovery(retryApp)
            : attemptPendingLiveDiscovery?.();
          if (!retryOperation) return;
          const retry = retryOperation.finally(() => {
            if (liveDiscoveryRetryTask === retry) {
              liveDiscoveryRetryTask = undefined;
            }
            scheduleLiveDiscoveryRetry();
          });
          liveDiscoveryRetryTask = retry;
        }, liveDiscoveryRetryDelayMs);
        liveDiscoveryRetryTimer.unref();
      };
      const cancelLiveDiscoveryRetry = (): void => {
        if (!liveDiscoveryRetryTimer) return;
        clearTimeout(liveDiscoveryRetryTimer);
        liveDiscoveryRetryTimer = undefined;
      };
      const publishLiveDiscovery = (
        candidateApp: Application,
      ): Promise<void> => {
        if (liveDiscoveryShuttingDown) return Promise.resolve();
        if (!resolveAcpHttpEnabled()) return Promise.resolve();
        if (candidateApp.locals?.['liveVoiceEnabled'] !== true)
          return Promise.resolve();
        liveDiscoveryEnabled = true;
        if (liveDiscoveryPublish) return liveDiscoveryPublish;
        const coordinator = candidateApp.locals?.['liveCoordinator'] as
          | { daemonInstanceNonce?: unknown }
          | undefined;
        const instanceNonce = coordinator?.daemonInstanceNonce;
        if (typeof instanceNonce !== 'string') return Promise.resolve();
        let publicationFailed = false;
        let publicationRetryable = false;
        const publication = serveAppLifecycle
          .startBoot()
          .then(() => loadLiveDiscoveryRuntime())
          .then(
            async ({
              handoffLiveDiscoveryOwner,
              LiveDiscoveryPublicationError,
              recordLiveDiscoveryPublishFailure,
              removeLiveDiscoveryFile,
              writeLiveDiscoveryFile,
            }) => {
              if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) return;
              liveDiscoveryBootRetryApp = undefined;
              warnedLiveDiscoveryBootFailure = false;
              const stableBaseDir = liveDiscoveryStableBaseDir;
              const runtimeBaseDir = path.resolve(liveRuntimeBaseDir);
              const targetBaseDirs = new Set<string>();
              if (runtimeBaseDir !== stableBaseDir) {
                targetBaseDirs.add(runtimeBaseDir);
              }
              targetBaseDirs.add(stableBaseDir);
              for (const baseDir of targetBaseDirs) {
                pendingLiveDiscoveryBaseDirs.add(baseDir);
              }
              const liveDiscoveryUrl = hostedHarnessPullMode
                ? ''
                : formatChannelWorkerDaemonUrl(
                    optsIn.hostname,
                    actualPort,
                    tlsOptions !== undefined,
                  );
              const record = {
                url: liveDiscoveryUrl,
                ...(token ? { token } : {}),
                protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
                pid: process.pid,
                instanceNonce,
              };
              attemptPendingLiveDiscovery = async () => {
                const targets = [...pendingLiveDiscoveryBaseDirs];
                const published: Array<{
                  runtimeBaseDir: string;
                  instanceNonce: string;
                  pid: number;
                }> = [];
                const rollbackPublished = async (): Promise<void> => {
                  for (const owner of published.splice(0)) {
                    try {
                      await removeLiveDiscoveryFile(
                        owner.runtimeBaseDir,
                        owner,
                      );
                    } catch (cleanupError) {
                      rememberLiveDiscoveryOwner(owner);
                      daemonLog.warn(
                        `failed to roll back Live Host discovery at ${owner.runtimeBaseDir}: ${
                          cleanupError instanceof Error
                            ? cleanupError.message
                            : String(cleanupError)
                        }`,
                      );
                    }
                  }
                };
                for (const runtimeBaseDir of targets) {
                  if (liveDiscoveryShuttingDown || !liveDiscoveryEnabled) {
                    await rollbackPublished();
                    return;
                  }
                  try {
                    await handoffLiveDiscoveryOwner(
                      runtimeBaseDir,
                      record,
                      async () => undefined,
                    );
                    await writeLiveDiscoveryFile(runtimeBaseDir, record);
                    published.push({
                      runtimeBaseDir,
                      instanceNonce,
                      pid: process.pid,
                    });
                  } catch (err) {
                    if (
                      err instanceof LiveDiscoveryPublicationError &&
                      err.published
                    ) {
                      published.push({
                        runtimeBaseDir,
                        instanceNonce,
                        pid: process.pid,
                      });
                    }
                    await rollbackPublished();
                    const warnMsg = recordLiveDiscoveryPublishFailure(
                      err,
                      runtimeBaseDir,
                      liveDiscoveryFailureState,
                    );
                    if (warnMsg) daemonLog.warn(warnMsg);
                    return;
                  }
                }
                for (const owner of published) {
                  pendingLiveDiscoveryBaseDirs.delete(owner.runtimeBaseDir);
                  warnedLiveDiscoveryOwners.delete(owner.runtimeBaseDir);
                  rememberLiveDiscoveryOwner(owner);
                }
              };
              await attemptPendingLiveDiscovery();
              scheduleLiveDiscoveryRetry();
            },
          )
          .catch((err) => {
            publicationFailed = true;
            publicationRetryable =
              err instanceof ConversationRuntimeOwnershipError && err.retryable;
            if (!publicationRetryable || !warnedLiveDiscoveryBootFailure) {
              warnedLiveDiscoveryBootFailure = publicationRetryable;
              daemonLog.warn(
                `failed to publish Live Host discovery: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          });
        const trackedPublication = publication.finally(() => {
          if (
            publicationFailed &&
            liveDiscoveryPublish === trackedPublication
          ) {
            liveDiscoveryPublish = undefined;
            if (
              publicationRetryable &&
              !liveDiscoveryShuttingDown &&
              liveDiscoveryEnabled
            ) {
              liveDiscoveryBootRetryApp = candidateApp;
              scheduleLiveDiscoveryRetry();
            }
          }
        });
        liveDiscoveryPublish = trackedPublication;
        return liveDiscoveryPublish;
      };
      const removeLiveDiscoveryOwners = async (): Promise<void> => {
        const owners = [...liveDiscoveryOwners];
        if (owners.length === 0) return;
        let removeLiveDiscoveryFile: LiveDiscoveryRuntime['removeLiveDiscoveryFile'];
        try {
          ({ removeLiveDiscoveryFile } = await loadLiveDiscoveryRuntime());
        } catch (err) {
          throw new Error('Failed to load Live discovery cleanup support.', {
            cause: err,
          });
        }
        const errors: unknown[] = [];
        for (const owner of owners) {
          try {
            await removeLiveDiscoveryFile(owner.runtimeBaseDir, owner);
            const index = liveDiscoveryOwners.indexOf(owner);
            if (index >= 0) liveDiscoveryOwners.splice(index, 1);
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            'Live Host discovery cleanup is incomplete.',
          );
        }
      };
      const unpublishLiveDiscovery = async (): Promise<void> => {
        liveDiscoveryEnabled = false;
        liveDiscoveryBootRetryApp = undefined;
        warnedLiveDiscoveryBootFailure = false;
        cancelLiveDiscoveryRetry();
        pendingLiveDiscoveryBaseDirs.clear();
        attemptPendingLiveDiscovery = undefined;
        await liveDiscoveryPublish;
        await liveDiscoveryRetryTask;
        liveDiscoveryPublish = undefined;
        liveDiscoveryRetryTask = undefined;
        await removeLiveDiscoveryOwners();
      };
      const attachLiveDiscoveryControl = (candidateApp: Application): void => {
        (
          candidateApp.locals as {
            setLiveDiscoveryEnabled?: (enabled: boolean) => Promise<void>;
            onConversationRuntimeReady?: () => void;
          }
        ).setLiveDiscoveryEnabled = (enabled) => {
          const operation = liveDiscoveryToggle.then(() =>
            enabled
              ? publishLiveDiscovery(candidateApp)
              : unpublishLiveDiscovery(),
          );
          liveDiscoveryToggle = operation.catch(() => undefined);
          return operation;
        };
        (
          candidateApp.locals as {
            onConversationRuntimeReady?: () => void;
          }
        ).onConversationRuntimeReady = () => {
          void publishLiveDiscovery(candidateApp);
        };
      };
      const cleanupLiveDiscovery = async (): Promise<void> => {
        liveDiscoveryShuttingDown = true;
        cancelLiveDiscoveryRetry();
        await liveDiscoveryToggle;
        await unpublishLiveDiscovery();
      };
      let shuttingDown = false;
      // A retention abort whose failing input is a cached teardown rejection
      // cannot converge by retrying: the next signal must force-exit instead of
      // re-entering the same drain. A genuine flush failure stays retryable.
      let retentionTeardownAborted = false;
      let closePromise: Promise<void> | undefined;
      let runtimeStartupTimer: NodeJS.Timeout | undefined;
      let runtimeStartAfterHealthTimer: NodeJS.Timeout | undefined;
      let runtimeStartFallbackTimer: NodeJS.Timeout | undefined;
      const runtimeStartupTimeoutMs = resolveRuntimeStartupTimeoutMs(
        deps.runtimeStartupTimeoutMs,
      );
      const clearRuntimeStartupTimer = (): void => {
        if (!runtimeStartupTimer) return;
        clearTimeout(runtimeStartupTimer);
        runtimeStartupTimer = undefined;
      };
      const clearRuntimeStartFallbackTimer = (): void => {
        if (!runtimeStartFallbackTimer) return;
        clearTimeout(runtimeStartFallbackTimer);
        runtimeStartFallbackTimer = undefined;
      };
      const clearRuntimeStartAfterHealthTimer = (): void => {
        if (!runtimeStartAfterHealthTimer) return;
        clearTimeout(runtimeStartAfterHealthTimer);
        runtimeStartAfterHealthTimer = undefined;
      };
      const cancelDeferredRuntimeStartup = (): void => {
        if (
          !deferRuntimeUntilFirstHealth ||
          runtimeStarting ||
          runtimeStartupSettled
        )
          return;
        daemonLog.info(
          'deferred runtime: cancelled, server closed before startup',
        );
        runtimeStartupSettled = true;
        const error = new Error(RUNTIME_STARTUP_CANCELLED_MESSAGE);
        runtimeStartupError = error.message;
        markRuntimeFailed(error);
      };
      const stopChannelWorkerAfterFailedStartup =
        async (): Promise<boolean> => {
          if (channelWorkerManagerStarting) {
            await channelWorkerManagerStarting.catch(() => undefined);
          }
          let stopped = true;
          if (channelWorkerManager) {
            try {
              await channelWorkerManager.shutdown();
            } catch (stopErr) {
              daemonLog.error(
                'channel worker stop after runtime startup error failed',
                stopErr instanceof Error ? stopErr : null,
              );
              stopped = false;
            }
          }
          await backgroundChannelStarter?.waitForSettlement();
          return stopped;
        };
      const failRuntimeStartup = async (
        err: unknown,
        bridgeForCleanup?: AcpSessionBridge,
      ): Promise<void> => {
        const error = err instanceof Error ? err : new Error(String(err));
        markServeAppStartupFailed(error);
        sessionPrRefreshGeneration += 1; // Cancel pending refresh before await.
        // Terminal startup failure: stop the standby pool and its pending
        // warmup timer so a daemon that will never serve parks no child.
        managedStandbyPool?.killAllSync();
        if (runtimeStartupSettled) {
          await disposeRuntimeAppResources(runtimeApp ?? runtimeAppForCleanup);
          return historyOwners.afterFailedStartup(bridgeForCleanup);
        }
        runtimeStartupSettled = true;
        workerStopped = undefined;
        await disposeRuntimeAppResources(runtimeApp ?? runtimeAppForCleanup);
        runtimeApp = undefined;
        clearRuntimeStartupTimer();
        const message = error.message;
        runtimeStartupError = message;
        if (
          startup.preheat.status === 'scheduled' ||
          startup.preheat.status === 'running'
        ) {
          startup.preheat.status = 'failed';
          startup.preheat.error = message;
        }
        writeStderrLine(`qwen serve: runtime startup failed: ${message}`);
        daemonLog.error('runtime startup failed', error);
        markRuntimeFailed(error);
        if (closeServerAfterChannelWorkerStartupFailure && server.listening) {
          diskSpace.dispose();
          server.close((closeErr) => {
            if (closeErr) {
              daemonLog.error(
                'server close after runtime startup error failed',
                closeErr,
              );
            }
          });
          server.closeAllConnections();
        }
        workerStopped = await stopChannelWorkerAfterFailedStartup();
        disposeDaemonEventLoopMonitor();
        if (workerStopped) removeCurrentServePidfile();
        await historyOwners.afterFailedStartup(bridgeForCleanup);
      };
      const armRuntimeStartupTimer = (): void => {
        if (runtimeStartupTimeoutMs <= 0 || runtimeStartupTimer) return;
        runtimeStartupTimer = setTimeout(() => {
          const timeoutError = new Error(
            `Daemon runtime startup timed out after ${runtimeStartupTimeoutMs}ms.`,
          );
          void failRuntimeStartup(timeoutError);
        }, runtimeStartupTimeoutMs);
        runtimeStartupTimer.unref();
      };
      const resolveRuntimeChannelGroups = async (
        channelSelection: ServeChannelSelection,
        candidateApp: Application,
        operation: 'initial' | 'set' | 'reload',
      ): Promise<readonly ChannelWorkspaceGroup[]> => {
        const registry = candidateApp.locals?.['workspaceRegistry'] as
          | WorkspaceRegistry
          | undefined;
        if (!registry) {
          throw new Error(
            'Workspace registry is not available for channel workers.',
          );
        }
        const runtimes = registry
          .list()
          .filter((runtime) => runtime.provenance !== 'live-conversation');
        if (runtimes.length <= 1 && operation === 'initial') {
          const primary = registry.primary;
          if (!primary.trusted) {
            throw Object.assign(
              new Error(
                `Primary workspace "${primary.workspaceCwd}" is not trusted; cannot host channels.`,
              ),
              { code: 'untrusted_workspace' },
            );
          }
          return [
            {
              workspaceCwd: primary.workspaceCwd,
              selection: channelSelection,
            },
          ];
        }
        const workerRuntime = await ensureChannelRuntime();
        const settingsRuntime = await loadSettingsRuntimeModules();
        const settingsByWorkspace = new Map<
          string,
          ReturnType<SettingsRuntime['loadSettings']>
        >();
        const channelRuntimes = runtimes.filter(
          (runtime) => !runtime.routeFileSystemFactory.sshWorkspace,
        );
        const channelGlobalLayersSnapshot =
          channelRuntimes.length > 1
            ? settingsRuntime.settings.readGlobalSettingsLayersSnapshot?.()
            : undefined;
        const grouping = resolveChannelWorkspaceGroups({
          workspaces: channelRuntimes.map((runtime) => {
            const settings = settingsRuntime.settings.loadSettings(
              runtime.workspaceCwd,
              {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !runtime.trusted,
                workspaceTrusted: runtime.trusted,
                ...(channelGlobalLayersSnapshot !== undefined
                  ? { globalLayersSnapshot: channelGlobalLayersSnapshot }
                  : {}),
              },
            );
            settingsByWorkspace.set(runtime.workspaceCwd, settings);
            return {
              workspaceCwd: runtime.workspaceCwd,
              primary: runtime.primary,
              trusted: runtime.trusted,
              provenance: runtime.provenance,
            };
          }),
          selection: channelSelection,
          loadChannelsConfig: (cwd) => {
            const settings = settingsByWorkspace.get(cwd);
            return settings
              ? workerRuntime.loadChannelsConfig(cwd, settings)
              : {};
          },
          // A runtime change must resolve ownership the way this daemon
          // already resolved it; without the hint a name that only boot could
          // disambiguate would start failing every PUT as ambiguous. Runtime
          // changes stay fail-fast, so no name is tolerated here.
          preferredOwners: channelOwnerHints,
        });
        if (!grouping.ok) {
          throw Object.assign(new Error(grouping.error.message), {
            code: grouping.error.code,
            ...(grouping.error.channel
              ? { channel: grouping.error.channel }
              : {}),
          });
        }
        return grouping.groups;
      };

      ensureChannelWorkerManager = (): Promise<ChannelWorkerManager> => {
        if (channelWorkerManager) return Promise.resolve(channelWorkerManager);
        if (channelWorkerManagerStarting) return channelWorkerManagerStarting;
        const starting = (async () => {
          const candidateApp = runtimeApp ?? runtimeAppForCleanup;
          const registry = candidateApp?.locals?.['workspaceRegistry'] as
            | WorkspaceRegistry
            | undefined;
          if (!candidateApp || !registry) {
            throw new Error(
              'Workspace registry is not available for channels.',
            );
          }
          const workerRuntime = await ensureChannelRuntime();
          if (
            shuttingDown ||
            channelControlDraining ||
            runtimeStartupError !== undefined
          ) {
            throw daemonDrainingError();
          }
          // TLS needs the operator spelling for SNI/SAN matching; plain HTTP
          // keeps the DNS-pinned bind address so workers do not resolve again.
          const workerHostname = tlsOptions ? optsIn.hostname : opts.hostname;
          const workerDaemonUrl = formatChannelWorkerDaemonUrl(
            workerHostname,
            actualPort,
            tlsOptions !== undefined,
          );

          (
            deps.channelWorkerUrlCertifier ??
            assertChannelWorkerDaemonUrlIsLocal
          )(workerDaemonUrl, workerHostname);
          if (tlsOptions && tlsCertPath) {
            await runChannelWorkerTlsTrustCheck({
              tlsCert: tlsOptions.cert,
              tlsCertPath,
              workerDaemonUrl,
              tlsVerificationDisabled:
                process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0',
              operatorCaCertPath: process.env['NODE_EXTRA_CA_CERTS'],
              resolveWorkerCaCertPath: workerRuntime.resolveWorkerCaCertPath,
              describeGaps: describeWorkerTlsTrustGaps,
              verifyTrust: deps.workerTlsTrustVerifier ?? verifyWorkerTlsTrust,
              isAborted: () =>
                shuttingDown ||
                channelControlDraining ||
                runtimeStartupError !== undefined,
              warn: (message) => daemonLog.warn(message),
            });
          }
          const createSupervisor =
            deps.channelWorkerSupervisorFactory ??
            workerRuntime.createChannelWorkerSupervisor;
          const createGroup = (groups: readonly ChannelWorkspaceGroup[]) =>
            workerRuntime.createChannelWorkerGroup({
              groups,
              registry,
              createSupervisor,
              shared: {
                cliEntryPath: workerRuntime.findCliEntryPath(),
                daemonUrl: workerDaemonUrl,
                ...(token ? { daemonToken: token } : {}),
                ...(tlsCertPath ? { workerTlsCaCertPath: tlsCertPath } : {}),
              },
              onReady: (snapshot) => {
                if (runtimeStartupError !== undefined) return;
                if (workspaceInputs.length > 1) {
                  daemonLog.info('channel worker ready', {
                    workspace: snapshot.workspaceCwd,
                    childPid: snapshot.pid,
                    channels: snapshot.channels,
                  });
                }
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onExit: (snapshot) => {
                const workspacePrefix =
                  workspaceInputs.length > 1
                    ? `workspace=${snapshot.workspaceCwd}, `
                    : '';
                daemonLog.warn(
                  `channel worker exited (${workspacePrefix}state=${snapshot.state}, childPid=${snapshot.pid ?? 'unknown'}, ` +
                    `code=${snapshot.exitCode ?? 'null'}, signal=${snapshot.signal ?? 'null'}, ` +
                    `error=${snapshot.error ?? 'none'}, restartCount=${snapshot.restartCount ?? 0}, ` +
                    `nextRestartAt=${snapshot.nextRestartAt ?? 'none'}, ` +
                    `staleHeartbeatAt=${snapshot.staleHeartbeatAt ?? 'none'})`,
                );
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onStateChange: () => {
                channelWorkerManager?.workerChanged();
                if (!runtimeStartupSettled) writeChannelWorkerPidfile();
              },
              onLog: ({ stream, line, workspaceCwd }) => {
                const message =
                  workspaceInputs.length > 1
                    ? `channel worker [${workspaceCwd}] ${stream}: ${line}`
                    : `channel worker ${stream}: ${line}`;
                if (stream === 'stderr') daemonLog.warn(message);
                else daemonLog.info(message);
              },
            });
          if (
            shuttingDown ||
            channelControlDraining ||
            runtimeStartupError !== undefined
          ) {
            throw daemonDrainingError();
          }
          channelWorkerManager = workerRuntime.createChannelWorkerManager({
            resolveGroups: (selection, operation) =>
              resolveRuntimeChannelGroups(selection, candidateApp, operation),
            createGroup,
            reserveLease: reserveChannelServicePidfile,
            releaseLease: releaseUnownedChannelLease,
            initialLeaseReserved: channelPidfileReserved,
            onCommittedSelection: (_selection, groups) => {
              channelWorkspaceGroups = groups;
              // The hosted channels are readable only after this commit, so
              // the alias-without-timer check has its first real chance here.
              warnPrWatchWithoutTimer?.();
              channelOwnerHints = new Map([
                ...bootChannelOwnerHints,
                ...groups.flatMap((group) =>
                  group.selection.mode === 'names'
                    ? group.selection.names.map(
                        (name) => [name, group.workspaceCwd] as const,
                      )
                    : [],
                ),
              ]);
              channelWebhookConfigVersion += 1;
              refreshChannelWebhookConfigs?.();
            },
            onStateChange: () => {
              if (runtimeStartupSettled) writeChannelWorkerPidfile();
            },
          });
          // Enqueue deferred `serve.channels` startup synchronously before any
          // concurrent control request awaiting `ensureChannelWorkerManager`
          // receives the manager, preserving FIFO ordering on the control lane.
          backgroundChannelStarter?.attachPending(channelWorkerManager);
          return channelWorkerManager;
        })();
        channelWorkerManagerStarting = starting;
        void starting.then(
          () => {
            if (channelWorkerManagerStarting === starting) {
              channelWorkerManagerStarting = undefined;
            }
          },
          () => {
            if (channelWorkerManagerStarting === starting) {
              channelWorkerManagerStarting = undefined;
            }
          },
        );
        return starting;
      };
      const releaseUnownedChannelLease = (): void => {
        removeCurrentServePidfile();
        if (channelPidfileReserved) {
          throw new Error('Failed to release the channel service lease.');
        }
      };
      backgroundChannelStarter = createBackgroundChannelStarter({
        ensureManager: () => ensureChannelWorkerManager!(),
        isDraining: () =>
          shuttingDown ||
          channelControlDraining ||
          runtimeStartupError !== undefined,
        bootChannelClaimants,
        boundWorkspace,
        recordRestoreFailures: (failures) =>
          channelRestoreFailures.record(failures),
        clearChannelSelection: () => {
          opts.channelSelection = undefined;
        },
        reportFailure: reportConfiguredChannelStartupFailure,
        releaseUnownedLease: releaseUnownedChannelLease,
        onReady: () => writeChannelWorkerPidfile(),
      });
      const completeRuntimeStartup = async (
        candidateApp: Application,
      ): Promise<void> => {
        if (runtimeStartupSettled) return;
        runtimeApp = candidateApp;
        attachLiveDiscoveryControl(candidateApp);
        const acpHandle = candidateApp.locals?.['acpHandle'] as
          | AcpHttpHandle
          | undefined;
        attachAcpWsTransport(acpHandle);
        const backgroundChannelSelection =
          opts.channelSelection && channelSelectionFromSettings
            ? opts.channelSelection
            : undefined;
        if (opts.channelSelection && !channelSelectionFromSettings) {
          closeServerAfterChannelWorkerStartupFailure = true;
          const manager = await ensureChannelWorkerManager!();
          await manager.startInitial(opts.channelSelection);
          if (runtimeStartupSettled) return;
        }
        if (runtimeStartupSettled) return;
        // Launch deferred `serve.channels` startup before mounting the runtime
        // app so no request arriving during `publishLiveDiscovery` can observe
        // `disabled` or create the manager ahead of the initial restore.
        if (
          backgroundChannelSelection &&
          !shuttingDown &&
          !channelControlDraining
        ) {
          backgroundChannelStarter?.launch(backgroundChannelSelection);
        }
        markServeAppStartupReady();
        await publishLiveDiscovery(candidateApp);
        if (runtimeStartupSettled) return;
        runtimeStartupSettled = true;
        clearRuntimeStartupTimer();
        markRuntimeReady();
      };
      const scheduleWorkspaceMcpDiscoveryAfterPreheat = (
        app: Application,
      ): void => {
        if (pinnedExecutionSandbox) return;
        if (runtimeStartupError !== undefined) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: runtime startup failed',
          );
          return;
        }
        if (shuttingDown) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: shutting down',
          );
          return;
        }
        const registry = app.locals?.['workspaceRegistry'] as
          | WorkspaceRegistry
          | undefined;
        const primaryEntry = registry?.primaryEntry;
        const runtime =
          primaryEntry?.state === 'active'
            ? primaryEntry.current?.runtime
            : undefined;
        if (!runtime) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: no primary runtime',
          );
          return;
        }
        const coordinator =
          getWorkspaceRuntimeCoordinatorIfSupported?.(runtime);
        if (!coordinator) {
          daemonLog.info(
            'workspace runtime ensure after preheat skipped: ' +
              'workspace runtime lifecycle is not supported',
          );
          return;
        }
        void coordinator
          .ensure({ keepAliveMs: ENSURE_KEEP_ALIVE_MS })
          .catch((err) => {
            if (shuttingDown || runtimeStartupError !== undefined) {
              return;
            }
            daemonLog.warn(
              `workspace runtime ensure after preheat failed: ${deepestErrorMessage(err)}`,
            );
          });
      };
      const startBridgePreheat = (
        bridge: AcpSessionBridge,
        app: Application,
      ): void => {
        startup.preheat.status = 'running';
        const preheatStartedAt = performance.now();
        bridge
          .preheat()
          .then(() => {
            startup.preheat.status = 'succeeded';
            startup.preheat.durationMs = Math.round(
              performance.now() - preheatStartedAt,
            );
            scheduleWorkspaceMcpDiscoveryAfterPreheat(app);
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            startup.preheat.status = 'failed';
            startup.preheat.durationMs = Math.round(
              performance.now() - preheatStartedAt,
            );
            startup.preheat.error = message;
            writeStderrLine(
              `qwen serve: ACP preheat failed, will retry on first session: ${message}`,
            );
          });
      };
      const startRuntime = (): boolean => {
        if (runtimeStarting) return false;
        armRuntimeStartupTimer();
        clearRuntimeStartAfterHealthTimer();
        clearRuntimeStartFallbackTimer();
        buildingRuntime = true;
        runtimeStarting = buildRuntime()
          .finally(() => {
            buildingRuntime = false;
          })
          .then(async (runtime) => {
            if (runtimeStartupSettled) {
              await disposeRuntimeAppResources(runtime.app);
              await historyOwners.afterFailedStartup(runtime.bridge);
              return;
            }
            bridgeRef = runtime.bridge;
            runtimeAppForCleanup = runtime.app;
            if (shuttingDown) {
              await failRuntimeStartup(
                new Error('Daemon runtime stopped before mounting.'),
                runtime.bridge,
              );
              return;
            }
            if (shouldPreheat && runtime.bridge && opts.standbyOnly !== true) {
              startBridgePreheat(runtime.bridge, runtime.app);
            }
            if (opts.standbyOnly === true) {
              // Start standby warmup before publishing runtimeApp so early
              // /runtime/ensure or /qwen/control/standby/bind calls see an
              // already-warming slot without racing.
              managedStandbyPool?.scheduleInitialWarmup();
            }
            await completeRuntimeStartup(runtime.app);
            if (opts.standbyOnly !== true) {
              // Arm only once startup is proven. A failed readiness path
              // already killed the pool, and a disposed pool ignores this call.
              managedStandbyPool?.scheduleInitialWarmup();
            }
          })
          .catch((err) => failRuntimeStartup(err));
        return true;
      };
      startRuntimeForRequest = startRuntime;
      const scheduleRuntimeStartFallback = (): void => {
        if (shuttingDown || runtimeStarting || runtimeStartFallbackTimer)
          return;
        daemonLog.info(
          `deferred runtime: scheduling fallback start in ${FAST_PATH_RUNTIME_START_FALLBACK_MS}ms`,
        );
        runtimeStartFallbackTimer = setTimeout(() => {
          runtimeStartFallbackTimer = undefined;
          if (shuttingDown) return;
          daemonLog.info('deferred runtime: fallback timer fired, starting');
          startRuntime();
        }, FAST_PATH_RUNTIME_START_FALLBACK_MS);
        runtimeStartFallbackTimer.unref();
      };
      startRuntimeAfterHealth = (): void => {
        if (shuttingDown || runtimeStarting || runtimeStartAfterHealthTimer) {
          return;
        }
        clearRuntimeStartFallbackTimer();
        daemonLog.info(
          `deferred runtime: health served, scheduling start in ${FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS}ms`,
        );
        runtimeStartAfterHealthTimer = setTimeout(() => {
          runtimeStartAfterHealthTimer = undefined;
          if (shuttingDown) return;
          daemonLog.info('deferred runtime: health timer fired, starting');
          startRuntime();
        }, FAST_PATH_RUNTIME_START_AFTER_HEALTH_MS);
        runtimeStartAfterHealthTimer.unref();
      };

      const onHostedHarnessSigQuit =
        opts.profile === 'hosted-harness' && process.platform !== 'win32'
          ? () => {
              const msg =
                `ignoring SIGQUIT in hosted-harness (pid=${process.pid}); ` +
                `supervised workers restart on exit — stop the managing process (e.g. qwen serve --managed) instead, ` +
                `or target the Java server PID for jstack`;
              daemonLog.warn(msg);
              writeStderrLineSafe(`qwen serve: ${msg}`);
            }
          : undefined;
      // Forward declaration so handle.close can detach the listener after
      // drain completes. The handler is registered just before `resolve()`.
      const onSignal = async (signal: NodeJS.Signals) => {
        if (shuttingDown || retentionTeardownAborted) {
          // Second signal forces exit. During drain (up to
          // ~15s for a stuck child + the 5s force-close timer) an
          // operator's reflexive `^C^C` would otherwise be dropped.
          // Match standard daemon behavior (nginx, redis, etc.):
          // first signal = graceful drain; second = hard exit.
          //
          // Synchronously SIGKILL every live `qwen --acp`
          // child BEFORE `process.exit(1)`. Otherwise the daemon
          // vanishes but its child processes keep running with
          // dangling stdin/stdout pipes — visible as orphan
          // `qwen` processes in the operator's `ps` output.
          daemonLog.warn(`received ${signal} during drain — forcing exit`);
          removeDiscoveryRecord();
          try {
            managedStandbyPool?.killAllSync();
            managedProcessRegistry?.killAllSync();
            channelWorkerManager?.killAllSync();
            for (const runtimeBridge of getRuntimeBridgesForCleanup()) {
              runtimeBridge.killAllSync();
            }
          } catch (err) {
            daemonLog.error(
              'force-kill error',
              err instanceof Error ? err : null,
            );
          }
          await flushDaemonLogBounded(
            daemonLog,
            DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
          );
          process.exit(1);
          return;
        }
        if (!loggerPublished) {
          loggerSignalOwned = true;
          loggerLifecycle.signalOwned();
        }
        daemonLog.warn(`received ${signal}, draining`);
        try {
          await handle.close();
          process.exit(runtimeStartupError === undefined ? 0 : 1);
        } catch (err) {
          daemonLog.error('shutdown error', err instanceof Error ? err : null);
          if (isWorktreeRetentionFlushError(err)) {
            await flushDaemonLogBounded(
              daemonLog,
              DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
            );
            return;
          }
          if (hasRetryableChannelWorkerShutdownError(err)) {
            daemonLog.error(
              'refusing to exit while a channel worker or service lease remains; signal again to retry after the child exits (another signal during that retry forces exit)',
            );
            return;
          }
          await flushDaemonLogBounded(
            daemonLog,
            DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
          );
          process.exit(1);
        }
      };
      const onUncaughtExceptionMonitor = () => {
        if (
          process.listenerCount('uncaughtException') === 0 &&
          !channelWorkerManager?.state().enabled
        ) {
          removeCurrentServePidfile();
        }
      };

      const handle: RunHandle = {
        server,
        url,
        bridge: handleBridge,
        webShellMounted,
        resolvedToken: token,
        runtimeReady,
        getPrimaryWorkspaceRuntime: () => {
          const registry = runtimeApp?.locals?.['workspaceRegistry'] as
            | WorkspaceRegistry
            | undefined;
          const entry = registry?.primaryEntry;
          return entry?.state === 'active' ? entry.current?.runtime : undefined;
        },
        getStartupWorkspaces: getCurrentStartupWorkspaces,
        getConversationsRootPath: () => liveConversationWorkspace.rootPath,
        getLocalControl: () =>
          (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
            'localControlService'
          ] as LocalControlService | undefined,
        close: () => {
          // Idempotent: cache the in-flight (or settled) close promise so
          // overlapping calls (e.g. test harness + signal handler firing
          // simultaneously) all observe the same drain cycle. Without this
          // each caller would arm its own force-close timer + invoke
          // bridge.shutdown / server.close redundantly.
          if (closePromise) return closePromise;
          closePromise = new Promise<void>((res, rej) => {
            shuttingDown = true;
            hostDrainPending = true;
            liveDiscoveryShuttingDown = true;
            cancelLiveDiscoveryRetry();
            channelControlDraining = true;
            const initiallyMountedApp = runtimeApp ?? runtimeAppForCleanup;
            const beginRuntimeCoordinatorDrains = (
              app: typeof initiallyMountedApp,
            ): void => {
              const registry = app?.locals?.['workspaceRegistry'] as
                | WorkspaceRegistry
                | undefined;
              for (const workspaceRuntime of registry?.list() ?? []) {
                getWorkspaceRuntimeCoordinatorIfSupported?.(
                  workspaceRuntime,
                )?.beginDrain();
              }
            };
            beginRuntimeCoordinatorDrains(initiallyMountedApp);
            const initiallyMountedStandbyBind = initiallyMountedApp?.locals?.[
              'standbyBindHandle'
            ] as { sealAndWait?: () => Promise<void> } | undefined;
            const initiallyMountedManagement = initiallyMountedApp?.locals?.[
              'workspaceManagementHandle'
            ] as { sealAndWait?: () => Promise<void> } | undefined;
            const initiallyMountedSessionMaintenance = initiallyMountedApp
              ?.locals?.['sessionArchiveCoordinator'] as
              | { sealMaintenanceAndWait?: () => Promise<void> }
              | undefined;
            const initiallyMountedConversationActivity = initiallyMountedApp
              ?.locals?.['conversationRuntimeActivity'] as
              | { sealAndWait?: () => Promise<void> }
              | undefined;
            // Calling an async function runs through its first await
            // synchronously. Seal an already-mounted runtime before close()
            // yields so no management request can enter the shutdown window.
            const initialStandbyBindWait =
              initiallyMountedStandbyBind?.sealAndWait?.();
            const initialManagementWait =
              initiallyMountedManagement?.sealAndWait?.();
            const initiallyMountedLive = initiallyMountedApp?.locals as
              | { sealAndWaitLiveCoordinator?: () => Promise<void> }
              | undefined;
            const initialLiveWait =
              initiallyMountedLive?.sealAndWaitLiveCoordinator?.();
            const initialSessionMaintenanceWait =
              initiallyMountedSessionMaintenance?.sealMaintenanceAndWait?.();
            const initialConversationActivityWait =
              initiallyMountedConversationActivity?.sealAndWait?.();
            const initiallyMountedHostedHarnessDrain = initiallyMountedApp
              ?.locals?.['drainHostedHarness'] as
              | (() => Promise<void>)
              | undefined;
            const initialHostedHarnessDrain =
              initiallyMountedHostedHarnessDrain?.();
            let processRegistryShutdown: Promise<Error | undefined> | undefined;
            const startProcessRegistryShutdown = () => {
              if (!managedStandbyPool && !managedProcessRegistry) return;
              processRegistryShutdown ??= (async () => {
                // Reap any booting standby before registry shutdown so its signal death cannot fail daemon stop.
                await managedStandbyPool?.shutdown().catch(() => {});
                try {
                  await managedProcessRegistry?.shutdown();
                  return undefined;
                } catch (err) {
                  return err instanceof Error ? err : new Error(String(err));
                }
              })();
            };
            startProcessRegistryShutdown();
            clearRuntimeStartAfterHealthTimer();
            clearRuntimeStartFallbackTimer();
            cancelDeferredRuntimeStartup();
            drainPreTransportUpgrades?.();
            // NOTE: the shutdown signal handlers stay attached during the
            // drain so a second signal can take the explicit force-exit path
            // above. Detaching them up front would leave Node's default signal
            // behavior in charge and could orphan agent children. We detach
            // AFTER drain completes (`finish` below).

            // The shared lifecycle closes the listener in parallel with this
            // host drain, then releases Conversations ownership only after both
            // the listener callback and every child/bridge drain are proven.
            let settled = false;
            // Track bridge.shutdown failures so close()
            // doesn't silently report success when the bridge
            // teardown itself failed. The contract says "resolves
            // when the listener has fully closed and the bridge is
            // drained" — propagating the failure lets `onSignal`
            // exit 1 instead of 0, and lets embedders react.
            let bridgeShutdownError: Error | undefined;
            let channelWorkerShutdownError: Error | undefined;
            let bridgesDrained = false;
            const finish = (err?: Error | null) => {
              if (settled) return;
              settled = true;
              const accessLogController = (
                (runtimeApp ?? runtimeAppForCleanup)?.locals as
                  | AccessLogAppLocals
                  | undefined
              )?.[ACCESS_LOG_CONTROLLER_LOCAL];
              accessLogController?.sealAndFlushSuppressed();
              const preserveSignalHandlers =
                channelWorkerShutdownError !== undefined &&
                channelWorkerManager?.state().enabled === true;
              if (!preserveSignalHandlers) {
                process.removeListener('SIGINT', onSignal);
                process.removeListener('SIGTERM', onSignal);
                process.removeListener('SIGHUP', onSignal);
                if (onHostedHarnessSigQuit) {
                  process.removeListener('SIGQUIT', onHostedHarnessSigQuit);
                }
              }
              process.removeListener(
                'uncaughtExceptionMonitor',
                onUncaughtExceptionMonitor,
              );
              void Promise.all([
                flushTranscriptIndexWrites?.().catch(() => undefined) ??
                  Promise.resolve(),
                activeModelRouteHealthTracker
                  ?.flushBaseline()
                  .catch(() => undefined)
                  .finally(() => activeModelRouteHealthTracker?.dispose()) ??
                  Promise.resolve(),
                coreRuntimePromise
                  ? coreRuntimePromise.then((core) => core.shutdownTelemetry())
                  : Promise.resolve(),
              ])
                .catch((telemetryErr) => {
                  writeStderrLine(
                    `qwen serve: telemetry shutdown error: ${
                      telemetryErr instanceof Error
                        ? telemetryErr.message
                        : String(telemetryErr)
                    }`,
                  );
                })
                .finally(async () => {
                  // Server.close error takes precedence (operator-visible
                  // listener problem); fall back to the bridge error
                  // captured during shutdown if any.
                  let finalErr =
                    err ?? bridgeShutdownError ?? channelWorkerShutdownError;
                  const retryableChannelClose =
                    channelWorkerShutdownError !== undefined &&
                    channelWorkerManager?.state().enabled === true;
                  if (retryableChannelClose) {
                    const retryableError = channelWorkerShutdownError!;
                    await flushDaemonLogBounded(
                      daemonLog,
                      DAEMON_LOG_FORCED_FLUSH_BUDGET_MS,
                    );
                    closePromise = undefined;
                    shuttingDown = false;
                    channelControlDraining = false;
                    retryableChannelWorkerShutdownErrors.add(retryableError);
                    rej(retryableError);
                    return;
                  }
                  try {
                    await cleanupLiveDiscovery();
                  } catch (cleanupError) {
                    const normalizedCleanupError =
                      cleanupError instanceof Error
                        ? cleanupError
                        : new Error(String(cleanupError));
                    if (finalErr) {
                      writeDaemonLifecycleBestEffort(() => {
                        daemonLog.error(
                          'Live Host discovery cleanup failed during shutdown',
                          normalizedCleanupError,
                        );
                      });
                    }
                    finalErr ??= normalizedCleanupError;
                  }
                  if (loggerPublished || loggerSignalOwned) {
                    writeDaemonLifecycleBestEffort(() => {
                      if (finalErr) {
                        daemonLog.error('daemon shutdown incomplete', finalErr);
                      } else {
                        daemonLog.info('daemon stopped');
                      }
                    });
                    clearLoaderKeyRejectionReporterIfCurrent(
                      loaderRejectionReporter,
                    );
                    await daemonLog.close();
                  }
                  restoreScrubbedLoaderEnv();
                  restoreManagedRuntimeMarker();
                  if (
                    bridgesDrained &&
                    !bridgeShutdownError &&
                    !channelWorkerShutdownError
                  ) {
                    hostDrainPending = false;
                    if (workerStopped === false) workerStopped = true;
                    historyOwners.releaseAll();
                  }
                  if (finalErr) rej(finalErr);
                  else res();
                });
            };

            void (
              coreRuntimePromise
                ? coreRuntimePromise.then((core) => core.forceFlushMetrics())
                : Promise.resolve()
            ).catch((flushErr) => {
              daemonLog.warn(
                `pre-shutdown metrics flush failed: ${
                  flushErr instanceof Error
                    ? flushErr.message
                    : String(flushErr)
                }`,
              );
            });

            Promise.resolve()
              .then(async () => {
                await waitForRuntimeStartingForShutdown(
                  runtimeStarting,
                  daemonLog,
                );
                const appForCleanup = runtimeApp ?? runtimeAppForCleanup;
                await (
                  appForCleanup?.locals?.['cleanupDaemonUpdate'] as
                    | (() => Promise<void>)
                    | undefined
                )?.();
                const standbyBindHandle = appForCleanup?.locals?.[
                  'standbyBindHandle'
                ] as { sealAndWait?: () => Promise<void> } | undefined;
                const workspaceManagementHandle = appForCleanup?.locals?.[
                  'workspaceManagementHandle'
                ] as { sealAndWait?: () => Promise<void> } | undefined;
                const sessionMaintenance = appForCleanup?.locals?.[
                  'sessionArchiveCoordinator'
                ] as
                  | { sealMaintenanceAndWait?: () => Promise<void> }
                  | undefined;
                const conversationActivity = appForCleanup?.locals?.[
                  'conversationRuntimeActivity'
                ] as { sealAndWait?: () => Promise<void> } | undefined;
                await initialStandbyBindWait;
                if (standbyBindHandle !== initiallyMountedStandbyBind) {
                  await standbyBindHandle?.sealAndWait?.();
                }
                await initialManagementWait;
                if (workspaceManagementHandle !== initiallyMountedManagement) {
                  await workspaceManagementHandle?.sealAndWait?.();
                }
                const liveLifecycleHandle = appForCleanup?.locals as
                  | { sealAndWaitLiveCoordinator?: () => Promise<void> }
                  | undefined;
                await initialLiveWait;
                if (liveLifecycleHandle !== initiallyMountedLive) {
                  await liveLifecycleHandle?.sealAndWaitLiveCoordinator?.();
                }
                await initialSessionMaintenanceWait;
                if (sessionMaintenance !== initiallyMountedSessionMaintenance) {
                  await sessionMaintenance?.sealMaintenanceAndWait?.();
                }
                await initialConversationActivityWait;
                if (
                  conversationActivity !== initiallyMountedConversationActivity
                ) {
                  await conversationActivity?.sealAndWait?.();
                }
                stopTrustPolicyMonitor(appForCleanup);
                const waitForTrustPolicyIdle = appForCleanup?.locals?.[
                  'waitForTrustPolicyIdle'
                ] as (() => Promise<void>) | undefined;
                await waitForTrustPolicyIdle?.().catch((err) => {
                  daemonLog.error(
                    'workspace trust reconciliation shutdown wait failed',
                    err instanceof Error ? err : null,
                  );
                });
                beginRuntimeCoordinatorDrains(appForCleanup);
                await initialHostedHarnessDrain;
                const mountedHostedHarnessDrain = appForCleanup?.locals?.[
                  'drainHostedHarness'
                ] as (() => Promise<void>) | undefined;
                if (
                  mountedHostedHarnessDrain !==
                  initiallyMountedHostedHarnessDrain
                ) {
                  await mountedHostedHarnessDrain?.();
                }
                startProcessRegistryShutdown();
                await disposeRuntimeAppResources(appForCleanup);
                disposeRateLimiters([bootstrapApp], (err) => {
                  daemonLog.warn(
                    `rate limiter dispose error: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                });
                disposeDaemonEventLoopMonitor();
                // Writer terminals are already in flight. Stop the worker
                // before tearing down the bridge state it is attached to.
                if (channelWorkerManagerStarting) {
                  await channelWorkerManagerStarting.catch(() => undefined);
                }
                if (channelWorkerManager) {
                  await channelWorkerManager.shutdown().catch((err) => {
                    daemonLog.error(
                      'channel worker stop error',
                      err instanceof Error ? err : null,
                    );
                    channelWorkerShutdownError =
                      err instanceof Error ? err : new Error(String(err));
                  });
                } else {
                  removeCurrentServePidfile();
                }
                await backgroundChannelStarter?.waitForSettlement();
                const shutdownError =
                  await shutdownWorkspaceBridgesAndDrainRetention({
                    locals: appForCleanup?.locals,
                    runtimeBridges: getRuntimeBridgesForCleanup(),
                    shutdownBridges,
                    channelWorkerShutdownError,
                    processRegistryShutdown,
                    logError: (message, error) =>
                      daemonLog.error(message, error),
                  });
                await branchWorktreeRecoveryTracker.drainAll();
                sharedSessionReaper?.dispose();
                sharedSessionReaper = undefined;
                if (shutdownError) {
                  bridgeShutdownError = shutdownError;
                } else {
                  bridgesDrained = true;
                }
              })
              .then(
                () => finish(),
                (error: unknown) => {
                  const err =
                    error instanceof Error ? error : new Error(String(error));
                  if (!isWorktreeRetentionFlushError(error)) return finish(err);
                  if (isWorktreeRetentionUncertainTeardownError(error)) {
                    retentionTeardownAborted = true;
                  }
                  closePromise = undefined;
                  shuttingDown = false;
                  rej(err);
                },
              );
          });
          return closePromise;
        },
      };
      closeHost = handle.close;
      handle.close = async (closeOptions) => {
        await serveAppLifecycle.close({
          deferCloseUntilDrain: () =>
            hasPendingForgetClaimsForApp(runtimeApp ?? runtimeAppForCleanup),
        });
        discoveryTracker.remove({
          preserveToken: closeOptions?.preserveDaemonToken === true,
        });
      };

      try {
        const resolved = resolveChannelWorkspaceGroupsAtListen();
        channelWorkspaceGroups = resolved?.groups;
        // Deferred-runtime listens commit the groups before this point; the
        // worker path commits later and re-runs the same one-shot check from
        // its callback.
        warnPrWatchWithoutTimer?.();
        if (resolved) {
          for (const skip of resolved.skipped) {
            const detail = sanitizeLogText(
              redactLogCredentials(skip.message),
              512,
            );
            writeStderrLine(
              `qwen serve: channel "${skip.channel}" was not restored: ${detail}`,
            );
            daemonLog.warn(`channel was not restored: ${detail}`, {
              code: skip.code,
              channel: skip.channel,
            });
            channelRestoreFailures.record(
              (bootChannelClaimants.get(skip.channel) ?? []).map(
                (workspaceCwd) => ({
                  workspaceCwd,
                  channel: skip.channel,
                  message: skip.message,
                }),
              ),
            );
          }
          if (resolved.skipped.length > 0) {
            // The committed selection has to name exactly what the groups
            // host: the worker manager, the service lease and
            // `/workspace/channel` all read it back, and a name nothing hosts
            // would report itself as enabled forever.
            const hosted = new Set(
              resolved.groups.flatMap((group) =>
                group.selection.mode === 'names' ? group.selection.names : [],
              ),
            );
            const remaining =
              opts.channelSelection?.mode === 'names'
                ? opts.channelSelection.names.filter((name) => hosted.has(name))
                : [];
            opts.channelSelection =
              remaining.length > 0
                ? { mode: 'names', names: remaining }
                : undefined;
            if (!opts.channelSelection) {
              channelWorkspaceGroups = undefined;
              removeCurrentServePidfile();
              reportConfiguredChannelStartupFailure(
                new Error('No configured channel could be hosted.'),
              );
            }
          }
        }
      } catch (err) {
        removeCurrentServePidfile();
        const error = err instanceof Error ? err : new Error(String(err));
        if (channelSelectionFromSettings) {
          opts.channelSelection = undefined;
          reportConfiguredChannelStartupFailure(error);
        } else {
          markServeAppStartupFailed(error);
          void serveAppLifecycle.close().then(
            () => reject(error),
            (closeError: unknown) =>
              reject(
                closeError instanceof Error
                  ? new AggregateError([error, closeError], error.message)
                  : error,
              ),
          );
          return;
        }
      }
      if (channelWorkspaceGroups) {
        for (const group of channelWorkspaceGroups) {
          daemonLog.info('channel worker group assigned', {
            workspace: group.workspaceCwd,
            channels:
              group.selection.mode === 'all' ? ['all'] : group.selection.names,
          });
        }
        if (opts.channelSelection?.mode === 'all') {
          writeStderrLine(
            channelSelectionFromSettings
              ? 'qwen serve: workspace serve.channels selection "all" is primary-workspace only; non-primary workspace channels are not hosted.'
              : 'qwen serve: --channel all is primary-workspace only; non-primary workspace channels are not hosted.',
          );
        }
      }
      if (hostedHarnessPullMode) {
        writeStdoutLine(
          `qwen serve running in pull-only hosted-harness mode ` +
            `(instance=${process.env['QWEN_HOSTED_HARNESS_INSTANCE_ID'] ?? 'unknown'}, ` +
            `workspace=${boundWorkspace})`,
        );
        writeStderrLine(
          `qwen serve: bound to workspace ${JSON.stringify(boundWorkspace)}`,
        );
        writeStderrLine(
          `qwen serve: startup timing: processToListenMs=${startup.processToListenMs} ` +
            `runQwenServeToListenMs=${startup.runQwenServeToListenMs}`,
        );
      } else {
        writeStdoutLine(
          `qwen serve listening on ${url} (mode=${opts.mode}, ` +
            `workspace=${boundWorkspace})`,
        );
        try {
          const discoveryLogPath = daemonLog.getLogPath();
          const managedLocalDiscovery = deps.managedLocalWeb
            ? buildDaemonDiscoveryManagedLocal({
                dataDirectory: deps.managedLocalWeb.dataDirectory,
                approvalMode: deps.managedLocalWeb.approvalMode,
                managedOnly: deps.managedLocalWeb.managedOnly,
                databaseEngine: deps.managedLocalWeb.localOps?.databaseEngine,
                databaseTarget: deps.managedLocalWeb.localOps?.databaseTarget,
                databasePasswordProtected:
                  deps.managedLocalWeb.localOps?.databasePasswordProtected,
              })
            : undefined;
          const serviceStartedAtIso = new Date().toISOString();
          discoveryTracker.publish({
            v: DAEMON_DISCOVERY_VERSION,
            pid: process.pid,
            port: actualPort,
            hostname: opts.hostname,
            url: daemonDiscoveryUrl(url),
            workspaces: workspaceInputs.map((workspace) => workspace.cwd),
            startupWorkspaces: workspaceInputs
              .filter((workspace) => workspace.startup)
              .map((workspace) => workspace.cwd),
            primaryWorkspace: boundWorkspace,
            conversationsDir: liveConversationWorkspace.rootPath,
            startedAt: inheritedProcessStartedAt ?? serviceStartedAtIso,
            ...(inheritedProcessStartedAt
              ? { serviceStartedAt: serviceStartedAtIso }
              : {}),
            auth: token ? 'bearer' : 'none',
            ...(generatedToken ? { tokenGenerated: true } : {}),
            web: opts.serveWebShell !== false,
            requireAuth: opts.requireAuth === true,
            ...(discoveryLogPath ? { logPath: discoveryLogPath } : {}),
            pidNamespace: currentPidNamespace(),
            ...(managedLocalDiscovery
              ? { managedLocal: managedLocalDiscovery }
              : {}),
          });
          process.once('exit', removeDiscoveryRecord);
        } catch (err) {
          writeStderrLine(
            `qwen serve: could not write the daemon discovery record: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        // The quickstart block keys off the address the socket actually bound:
        // a DNS name that resolves to loopback binds loopback only, so its
        // addresses and QR would be undialable from anywhere else, while a
        // generated bearer is still printed because it is the operator's only
        // way in.
        const boundAddress =
          typeof addr === 'object' && addr ? addr.address : opts.hostname;
        // The settings source is resolved here rather than in the yargs
        // command layer so the serve fast path (which never runs that
        // handler) honors serve.tokenQr identically. An explicit flag
        // (either polarity) wins over the setting; the setting applies
        // only when the flag was omitted.
        const settingTokenQr = bootSettings?.serve?.tokenQr;
        if (
          opts.tokenQr === undefined &&
          settingTokenQr !== undefined &&
          typeof settingTokenQr !== 'boolean'
        ) {
          // Validated here rather than in the shared settings reader:
          // throwing there would discard the whole summary — policy.* and
          // serve.channels with it, silently downgrading permission
          // mediation to its default — because of a display knob. Name the
          // field and its type, never the value: a malformed value may be a
          // literal token pasted into the setting, and a `${VAR}` placeholder
          // outside INTERNAL_SECRET_ENV_VARS is substituted before it reaches
          // here — echoing either would re-publish a live bearer into
          // captured stderr on every boot.
          writeStderrLine(
            `qwen serve: serve.tokenQr must be a boolean; ignoring a ${typeof settingTokenQr} value.`,
          );
        }
        // A workspace settings file may carry serve.tokenQr, but only
        // operator-owned scopes may set it. The interactive CLI warns about
        // the drop via getSettingsWarnings; the serve fast path has no
        // LoadedSettings, so the one path that reads the key names it itself.
        for (const ignoredKey of bootSettings?.ignoredWorkspaceKeys ?? []) {
          writeStderrLine(
            `qwen serve: ${ignoredKey} in workspace settings ` +
              `(${path.join(boundWorkspace, '.qwen', 'settings.json')}) is ` +
              'ignored; it is honored from user, system, and system-defaults ' +
              'scopes only.',
          );
        }
        // One resolved posture, not a requested/vetoed boolean pair whose two
        // falses mean opposite things: the veto is derived from the flag
        // alone, so a settings-level `false` only declines the opt-in and
        // leaves the default policy suppression in charge.
        const tokenQrMode =
          opts.tokenQr === false
            ? ('veto' as const)
            : opts.tokenQr === true || settingTokenQr === true
              ? ('force' as const)
              : ('policy' as const);
        // Name why a requested QR cannot print instead of discarding the
        // request silently — the same silent-no-op shape this flag exists to
        // remove. Outside the `if (token)` block on purpose: a loopback bind
        // with no bearer is the commonest inert case, and it must be reported
        // too.
        const tokenQrNoEffect = tokenQrNoEffectReason({
          requested: tokenQrMode === 'force',
          webShellMounted,
          boundAddress,
          generated: generatedToken,
        });
        if (tokenQrNoEffect) writeStderrLine(tokenQrNoEffect);
        if (remoteOAuthRuntime) {
          writeStderrLine(remoteOAuthRuntime.startupBanner());
        }
        if (
          token &&
          (!remoteOAuthRuntime || remoteOAuthRuntime.config.allowBearer)
        ) {
          void printRemoteQuickstart({
            bind: opts.hostname,
            boundAddress,
            port: actualPort,
            tls: Boolean(tlsOptions),
            token,
            generated: generatedToken,
            web: webShellMounted,
            tokenQrMode,
          });
        }
        // Operator log on stderr too (systemd/docker/k8s default
        // captures only stderr for service diagnostics, and the
        // workspace= breadcrumb is the single piece of information
        // operators need most when triaging migration issues —
        // "did the daemon bind to the right workspace?"). The stdout
        // line above stays put so integration tests + scripts that
        // parse stdout for the listening URL keep working;
        // `JSON.stringify(boundWorkspace)` quotes the value
        // symmetrically with the workspace_mismatch log (defends
        // against control-char log injection if `boundWorkspace`
        // somehow contained one — operator-controlled today, but
        // cheap defense-in-depth).
        writeStderrLine(
          `qwen serve: bound to workspace ${JSON.stringify(boundWorkspace)}`,
        );
        writeStderrLine(
          `qwen serve: startup timing: processToListenMs=${startup.processToListenMs} ` +
            `runQwenServeToListenMs=${startup.runQwenServeToListenMs}`,
        );
        if (!token && !remoteOAuthRuntime) {
          writeStderrLine(
            `qwen serve: trusted loopback mode; local callers have full API ` +
              `access without bearer authentication, including code execution ` +
              `as the daemon user. Use --require-auth with ` +
              `${QWEN_SERVER_TOKEN_ENV} on shared or untrusted hosts.`,
          );
          if (opts.clientMcpOverWs === true) {
            writeStderrLine(
              `qwen serve: client-hosted MCP tools are accepted over the WebSocket without auth. ` +
                `Set ${QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV}=0 to disable.`,
            );
          }
        } else if (opts.requireAuth) {
          writeStderrLine(
            remoteOAuthRuntime && !remoteOAuthRuntime.config.allowBearer
              ? 'qwen serve: --require-auth enabled (OAuth browser session mandatory on every route, including loopback /health).'
              : 'qwen serve: --require-auth enabled (bearer token mandatory on every route, including loopback /health).',
          );
        }
        writeStderrLine(
          `qwen serve: manage this daemon with \`qwen daemon status\`, ` +
            `\`qwen daemon logs --port ${actualPort} --follow\`, or ` +
            `\`qwen daemon stop --port ${actualPort}\`.`,
        );
      }

      if (deps.installSignalHandlers !== false) {
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        process.on('SIGHUP', onSignal);
        if (onHostedHarnessSigQuit) {
          process.on('SIGQUIT', onHostedHarnessSigQuit);
        }
      }
      process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);

      // The per-attempt boot-error listener was removed by handleListening.
      // Keep the lifecycle listener and add persistent runtime diagnostics.
      server.on('error', (err) => {
        daemonLog.error('server error', err instanceof Error ? err : null);
      });
      // A failed runtime start is terminal either way. A launcher waiting for
      // the child (the deferred fast path, `qwen daemon start`) learns it from
      // this marker; without one it would only see the published listener and
      // report a daemon that is already past the point of serving.
      process.on('exit', () => {
        if (runtimeStartupError !== undefined && !process.exitCode) {
          process.exitCode = 1;
        }
      });
      const preparedRuntimeApp = runtimeApp ?? runtimeAppForCleanup;
      if (preparedRuntimeApp && bridgeRef && deps.bridge) {
        runtimeApp ??= preparedRuntimeApp;
        attachLiveDiscoveryControl(preparedRuntimeApp);
        if (shouldPreheat && opts.standbyOnly !== true) {
          startBridgePreheat(bridgeRef, preparedRuntimeApp);
        }
        if (opts.channelSelection && !runtimeStartupSettled) {
          armRuntimeStartupTimer();
          runtimeStarting = completeRuntimeStartup(preparedRuntimeApp).catch(
            (err) => failRuntimeStartup(err, bridgeRef),
          );
        } else {
          const acpHandle = preparedRuntimeApp.locals?.['acpHandle'] as
            | AcpHttpHandle
            | undefined;
          attachAcpWsTransport(acpHandle);
          markServeAppStartupReady();
          void publishLiveDiscovery(preparedRuntimeApp);
          if (!runtimeStartupSettled) {
            runtimeStartupSettled = true;
            clearRuntimeStartupTimer();
            markRuntimeReady();
          }
        }
      } else if (deferRuntimeUntilFirstHealth) {
        void primeGitAvailability();
        scheduleRuntimeStartFallback();
      } else {
        void primeGitAvailability();
        startRuntime();
      }

      if (deps.resolveOnListen) {
        loggerPublished = true;
        loggerLifecycle.published();
        void (liveDiscoveryPublish ?? Promise.resolve()).then(() =>
          resolve(handle),
        );
      } else {
        void runtimeReady.then(
          async () => {
            await liveDiscoveryPublish;
            loggerPublished = true;
            loggerLifecycle.published();
            resolve(handle);
          },
          (err) => {
            void handle.close().then(
              () => {
                reject(err instanceof Error ? err : new Error(String(err)));
              },
              (closeErr) => {
                writeDaemonLifecycleBestEffort(() =>
                  daemonLog.error(
                    'shutdown after runtime startup error failed',
                    closeErr instanceof Error ? closeErr : null,
                  ),
                );
                if (hasRetryableChannelWorkerShutdownError(closeErr)) {
                  writeDaemonLifecycleBestEffort(() =>
                    daemonLog.error(
                      'runtime startup failed, but qwen serve remains alive to retain the channel service lease until worker exit is confirmed',
                    ),
                  );
                  return;
                }
                reject(err instanceof Error ? err : new Error(String(err)));
              },
            );
          },
        );
      }
    };
    // Late-assigned where the pre-transport upgrade park is set up below
    // (close() is defined on the handle first): close() drains the park so an
    // upgrade-detached socket cannot hold the listener open.
    let drainPreTransportUpgrades: (() => void) | undefined = undefined;
    let server: Server;
    if (tlsOptions) {
      try {
        server = https.createServer(tlsOptions, app);
      } catch (err) {
        // createSecureContext throws a raw OpenSSL string (e.g.
        // "error:0B080074:...key values mismatch") when cert/key don't pair.
        // Wrap it so the operator gets the same actionable framing as the
        // --tls-cert/--tls-key read errors above.
        reject(
          new Error(
            `--tls-cert "${opts.tlsCert}" and --tls-key "${opts.tlsKey}" ` +
              `could not be loaded (do they match?): ` +
              `${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
    } else {
      server = deps.httpServerFactory?.(app) ?? createServer(app);
    }
    if (hostedHarnessPullMode) {
      serveAppLifecycle.bindListenerless({
        startupReady: serveAppStartupReady,
        drainHost: () =>
          closeHost ? closeHost() : historyOwners.beforeListen(),
      });
    } else {
      // TCP keepalive on every accepted socket; the LAN listeners register
      // the same helper. Boundary with the SSE writer-stall reaper: see
      // socket-keepalive.ts.
      enableSocketKeepalive(server);
      serveAppLifecycle.bindServer(server, {
        startupReady: serveAppStartupReady,
        drainHost: async () => {
          if (closeHost) return closeHost();
          try {
            if (server.listening) {
              await new Promise<void>((resolve, rejectClose) => {
                server.close((error) => {
                  if (error) rejectClose(error);
                  else resolve();
                });
              });
            }
          } finally {
            await historyOwners.beforeListen();
          }
        },
      });
    }

    // A deferred boot (deferRuntimeUntilFirstHealth) listens before the
    // runtime app — and its ACP WebSocket transport — exists. With no
    // 'upgrade' listener registered yet, Node routes an upgrade request to
    // Express as a plain GET, which the delegating app holds until the
    // runtime is ready and then forwards to the SSE GET handler: the client
    // sees a misleading 406 instead of a socket. Park early upgrades here
    // and replay them once the runtime settles with a transport attached —
    // the same settle boundary the delegating app's REST hold waits on.
    // Unlike the REST hold this parks pre-auth (the replayed handshake
    // re-authenticates in the acp-http listener), so the queue is capped and
    // sockets whose peer went away are evicted. Once startup settles or
    // fails without a transport the answer is a terminal 503, and a runtime
    // that settles without a transport (handle-less app) restores the
    // Express fall-through for later upgrades.
    const preTransportUpgrades: Array<{
      req: IncomingMessage;
      socket: Duplex;
      head: Buffer;
      detach: () => void;
    }> = [];
    let acpWsTransportAttached = false;
    let preTransportUpgradeGateClosed = false;
    const dropPreTransportUpgrade = (socket: Duplex): void => {
      const index = preTransportUpgrades.findIndex(
        (queued) => queued.socket === socket,
      );
      if (index !== -1) preTransportUpgrades.splice(index, 1);
    };
    const answerPreTransportUpgrade503 = (
      socket: Duplex,
      retryable: boolean,
    ): void => {
      // Retry-After only while the daemon may still finish booting (queue
      // overflow); the settle/failure flushes are terminal — this process
      // never retries the runtime startup.
      // Gate-closed and overflow answers reach sockets that never entered
      // the park, so they carry no error sink; attach one before writing so
      // a peer that resets instead of reading the answer cannot surface an
      // uncaught ECONNRESET (a TLS socket's write flushes asynchronously, so
      // the window is real there even though a plain-HTTP same-tick
      // write+destroy does not reproduce it).
      socket.once('error', () => {});
      socket.write(
        retryable
          ? 'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n'
          : 'HTTP/1.1 503 Service Unavailable\r\n\r\n',
      );
      socket.destroy();
    };
    const releasePreTransportUpgrades = (): void => {
      const queued = preTransportUpgrades.splice(0);
      let rejected = 0;
      for (const { req, socket, head, detach } of queued) {
        detach();
        if (socket.destroyed) continue;
        if (acpWsTransportAttached) {
          // 'upgrade' listeners run in registration order: this guard is
          // first and returns immediately once the transport is attached,
          // so the acp-http listener performs the real upgrade (auth, path
          // routing, handshake) exactly as for a direct arrival.
          server.emit('upgrade', req, socket, head);
        } else {
          rejected += 1;
          answerPreTransportUpgrade503(socket, false);
        }
      }
      if (rejected > 0) {
        daemonLog.warn(
          `deferred runtime: answered ${rejected} parked upgrade(s) with ` +
            '503 (no ACP transport attached)',
        );
      }
    };
    const attachAcpWsTransport = (
      acpHandle: AcpHttpHandle | undefined,
    ): void => {
      if (!acpHandle || acpWsTransportAttached) return;
      acpHandle.attachServer(server);
      acpWsTransportAttached = true;
      // Parked upgrades are deliberately not released here: attach precedes
      // channel-worker startup in completeRuntimeStartup, and the REST hold
      // ends only when runtimeReady settles. The runtimeReady handlers below
      // release the queue, keeping WS clients on the same settle boundary.
    };
    const preTransportUpgradeGuard = (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ): void => {
      if (acpWsTransportAttached) return;
      if (preTransportUpgradeGateClosed) {
        answerPreTransportUpgrade503(socket, false);
        return;
      }
      if (preTransportUpgrades.length >= PRE_TRANSPORT_UPGRADE_HOLD_MAX) {
        answerPreTransportUpgrade503(socket, true);
        return;
      }
      // Node detaches its own error handling before emitting 'upgrade', so
      // without these sinks a peer that resets or abandons a parked socket
      // would surface as an uncaught ECONNRESET and take the daemon down.
      const dropAndDestroy = (): void => {
        dropPreTransportUpgrade(socket);
        socket.destroy();
      };
      const drop = (): void => dropPreTransportUpgrade(socket);
      const entry = { req, socket, head, detach: (): void => {} };
      // The upgrade path leaves the socket neither flowing nor paused, so an
      // unread byte would stall FIN/RST delivery and the eviction above would
      // never fire. Keep reading while parked: bytes accumulate into the
      // entry's head (they are a pipelined first frame, replayed in order),
      // and a peer that floods past the cap is dropped.
      const accumulate = (chunk: Buffer): void => {
        if (
          entry.head.byteLength + chunk.byteLength <=
          PRE_TRANSPORT_UPGRADE_HEAD_MAX
        ) {
          entry.head = Buffer.concat([entry.head, chunk]);
        } else {
          dropAndDestroy();
        }
      };
      const detach = (): void => {
        socket.removeListener('data', accumulate);
        socket.removeListener('error', dropAndDestroy);
        socket.removeListener('end', dropAndDestroy);
        socket.removeListener('close', drop);
      };
      entry.detach = detach;
      socket.on('data', accumulate);
      socket.once('error', dropAndDestroy);
      socket.once('end', dropAndDestroy);
      socket.once('close', drop);
      preTransportUpgrades.push(entry);
      daemonLog.info(
        `deferred runtime: parked pre-transport upgrade ${
          req.url?.split('?', 1)[0] ?? '/'
        } from ${
          (socket as { remoteAddress?: string }).remoteAddress ?? 'unknown'
        } (${preTransportUpgrades.length} held)`,
      );
      // A socket opened before any REST request must still force the
      // deferred runtime up, same as the delegating app's start-on-request.
      if (!runtimeStartupSettled) startRuntimeForRequest?.();
    };
    if (!hostedHarnessPullMode) {
      server.on('upgrade', preTransportUpgradeGuard);
    }
    drainPreTransportUpgrades = () => {
      preTransportUpgradeGateClosed = true;
      const queued = preTransportUpgrades.splice(0);
      for (const { socket, detach } of queued) {
        detach();
        if (socket.destroyed) continue;
        answerPreTransportUpgrade503(socket, false);
      }
    };
    void runtimeReady.then(
      () => {
        // A runtime that settles without a transport (handle-less app:
        // hosted-harness profile, QWEN_SERVE_ACP_HTTP=0) must keep the
        // Express fall-through its routes already expose (hidden 404, SSE
        // 406), so the guard steps aside for later upgrades. Upgrades that
        // raced the startup window still get the gate's terminal 503.
        const acpHandle = (runtimeApp ?? runtimeAppForCleanup)?.locals?.[
          'acpHandle'
        ] as AcpHttpHandle | undefined;
        if (!acpHandle) {
          server.removeListener('upgrade', preTransportUpgradeGuard);
          daemonLog.info(
            'deferred runtime: settled without an ACP transport, ' +
              'restoring Express upgrade fall-through',
          );
        }
        preTransportUpgradeGateClosed = true;
        releasePreTransportUpgrades();
      },
      () => {
        // failRuntimeStartup has already disposed the runtime app, which
        // removes the transport listener the latch vouches for. Re-derive
        // the latch from the actual listener count — this server also hosts
        // the guard, so an attached transport means more than one 'upgrade'
        // listener — so the release below answers parked upgrades instead of
        // emitting them into a void, and the guard's attached-check stops
        // swallowing later upgrades.
        if (acpWsTransportAttached && server.listenerCount('upgrade') < 2) {
          acpWsTransportAttached = false;
        }
        // A failed startup never retries (runtimeStarting is never reset),
        // so a handle-less configuration must not keep the raw gate: it
        // would answer every upgrade pre-auth for the rest of the process
        // lifetime. The app-local handle cannot decide here — a failed
        // buildRuntime leaves both runtimeApp and runtimeAppForCleanup
        // undefined — so mirror the boot-time mount condition instead.
        if (
          opts.profile === 'hosted-harness' ||
          !resolveAcpHttpEnabled(daemonRuntimeBaseEnv)
        ) {
          server.removeListener('upgrade', preTransportUpgradeGuard);
          daemonLog.info(
            'deferred runtime: startup failed without an ACP transport, ' +
              'restoring Express upgrade fall-through',
          );
        }
        preTransportUpgradeGateClosed = true;
        releasePreTransportUpgrades();
      },
    );

    const tryListen = (attemptPort: number, attempt: number): void => {
      const handleListening = (): void => {
        server.removeListener('error', handleError);
        const address = server.address();
        if (
          trustedLoopbackMode &&
          (typeof address !== 'object' ||
            address === null ||
            !isLoopbackAddress(address.address))
        ) {
          const resolvedAddress =
            typeof address === 'object' && address !== null
              ? address.address
              : String(address);
          const error = new Error(
            `Refusing trusted-loopback mode because ${opts.hostname} ` +
              `bound to non-loopback address ${resolvedAddress}. Set ` +
              `${QWEN_SERVER_TOKEN_ENV} or pass --token, or bind to an ` +
              `explicit loopback address.`,
          );
          removeCurrentServePidfile();
          markServeAppStartupFailed(error);
          void serveAppLifecycle.close().then(
            () => reject(error),
            (closeError: unknown) =>
              reject(
                closeError instanceof Error
                  ? new AggregateError([error, closeError], error.message)
                  : error,
              ),
          );
          return;
        }
        onListening();
      };
      const handleError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('listening', handleListening);
        const nextPort = attemptPort + 1;
        // The control plane names the Hosted Harness by its exact port, so a
        // moved Harness would start while no Session could reach it.
        if (err.code === 'EADDRINUSE' && opts.profile === 'hosted-harness') {
          writeStderrLine(
            `qwen serve: port ${attemptPort} is in use; --profile hosted-harness does not move to another port`,
          );
        } else if (
          err.code === 'EADDRINUSE' &&
          opts.port !== 0 &&
          nextPort <= 65535 &&
          attempt < MAX_PORT_ATTEMPTS - 1
        ) {
          writeStderrLine(
            `qwen serve: port ${attemptPort} is in use, trying ${nextPort}...`,
          );
          tryListen(nextPort, attempt + 1);
          return;
        }
        if (err.code === 'EADDRINUSE' && attempt > 0) {
          writeStderrLine(
            `qwen serve: all ports ${opts.port}–${attemptPort} are in use`,
          );
        }
        removeCurrentServePidfile();
        markServeAppStartupFailed(err);
        void serveAppLifecycle.close().then(
          () => reject(err),
          (closeError: unknown) =>
            reject(
              closeError instanceof Error
                ? new AggregateError([err, closeError], err.message)
                : err,
            ),
        );
      };
      try {
        server.once('listening', handleListening);
        server.once('error', handleError);
        server.listen(attemptPort, listenHostname);
      } catch (err) {
        // Synchronous listen failure (e.g. invalid address) — not
        // recoverable via port bump.
        removeCurrentServePidfile();
        server.removeListener('listening', handleListening);
        server.removeListener('error', handleError);
        const error = err instanceof Error ? err : new Error(String(err));
        markServeAppStartupFailed(error);
        void serveAppLifecycle.close().then(
          () => reject(error),
          (closeError: unknown) =>
            reject(
              closeError instanceof Error
                ? new AggregateError([error, closeError], error.message)
                : error,
            ),
        );
        return;
      }
    };

    if (hostedHarnessPullMode) {
      onListening();
    } else {
      tryListen(opts.port, 0);
    }
  });
}
