/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionScannerUnavailableReason } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { MAX_REGISTERED_WORKSPACES } from './workspace-inputs.js';
import type { ServeProtocolVersions } from './capabilities.js';
import type { AcpHttpHandle, AcpHttpSnapshot } from './acp-http/index.js';
import {
  ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
  ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION,
  ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION,
} from './acp-http/pre-attach-budget.js';
import type { DeviceFlowRegistry } from './auth/device-flow.js';
import type {
  DaemonLogger,
  DaemonLogHealth,
  DaemonLogIssue,
  DaemonLogMode,
} from './daemon-logger.js';
import type { BridgeChannelQuarantineSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  createIdleWorkspaceMcpStatus,
  createIdleWorkspaceToolsStatus,
} from '@qwen-code/acp-bridge/status';
import {
  errorMessage,
  fallbackOnAcpMethodNotFound,
} from './server/acp-method-not-found.js';
import type {
  AcpSessionBridge,
  BridgeDaemonStatusSnapshot,
} from './acp-session-bridge.js';
import {
  MAX_CHILD_HEAP_MB,
  MIN_CHILD_HEAP_MB,
  recommendedChildShareMb,
  type DaemonMemoryBudget,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type {
  ChildHeapMode,
  ChildHeapPolicySnapshot,
} from '@qwen-code/acp-bridge/childHeapPolicy';
import {
  computeDaemonMemoryPressure,
  computeDaemonTreeMemoryPressure,
  type DaemonMemoryPressure,
  type DaemonTreeMemoryPressure,
} from './daemon-memory-pressure.js';
import type { DaemonCleanupSnapshot } from './daemon-cleanup.js';
import { isLoopbackBind } from './loopback-binds.js';
import type { RateLimiterInstance, RateLimitTier } from './rate-limit.js';
import type { ServeOptions } from './types.js';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from './channel-restore-failures.js';
import {
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
} from './channel-worker-startup-ipc.js';
import type { ChannelWorkerGroupSnapshot } from './channel-worker-group.js';
import {
  dedupeManagedRuntimesByBridge,
  type DaemonMetricsBucket,
  type DaemonSlowRouteSummary,
  type DaemonTurnTimingSummary,
} from './daemon-metrics-ring.js';
import type {
  DaemonWorkspaceService,
  WorkspaceRequestContext,
} from './workspace-service/index.js';
import type { TotalSessionAdmissionSnapshot } from './total-session-admission.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import {
  buildDiskSpaceIssue,
  type DiskSpaceSnapshot,
} from './disk-space-monitor.js';
import {
  applyHostMemoryToIssues,
  type HostMemorySnapshot,
} from './host-memory-monitor.js';
import {
  buildHostResourceIssues,
  type HostResourceLimitsSnapshot,
} from './host-resource-limits.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';
import type { ListenerKind } from './local-control/listener-identity.js';
import type { StreamOccupancySnapshot } from './sse-occupancy.js';
import {
  buildBootstrapDaemonStatusHealthResponse,
  buildDaemonStatusHealthResponse,
  parseDaemonStatusMetricsSince,
  type DaemonStatusHealthResponse,
  type ParseDaemonStatusMetricsSinceResult,
} from './daemon-status-health.js';

export {
  buildBootstrapDaemonStatusHealthResponse,
  parseDaemonStatusMetricsSince,
  type DaemonStatusHealthResponse,
  type ParseDaemonStatusMetricsSinceResult,
};

// Re-export so downstream consumers (server.ts, routes, the SDK type mirror)
// import the bucket shape from the status module alongside the rest of the
// response contract, matching how DaemonPerfSnapshot is sourced.
export type {
  DaemonMetricsBucket,
  DaemonSlowRouteSummary,
  DaemonTurnTimingSummary,
};

const DEFAULT_LISTENER_MAX_CONNECTIONS = 256;
const SECTION_TIMEOUT_MS = 1_000;
const CAPACITY_WARNING_RATIO = 0.8;

export type DaemonStatusDetail = 'health' | 'summary' | 'full';
export type DaemonStatusLevel = 'ok' | 'warning' | 'error';
type SectionStatus = DaemonStatusLevel | 'unavailable';
type IssueSeverity = 'warning' | 'error';
type SectionSummary = Record<string, string | number | boolean | null>;
type StatusRecord = Record<string, unknown>;

export type DaemonStartupPreheatStatus =
  | 'external_bridge'
  | 'not_scheduled'
  | 'scheduled'
  | 'running'
  | 'succeeded'
  | 'failed';

export interface DaemonStartupSnapshot {
  processStartedAt: string;
  listenerReadyAt?: string;
  processToListenMs?: number;
  runQwenServeToListenMs?: number;
  preheat: {
    status: DaemonStartupPreheatStatus;
    durationMs?: number;
    error?: string;
  };
}

export interface DaemonStatusIssue {
  code:
    | 'session_capacity_high'
    | 'total_session_capacity_high'
    | 'connection_capacity_high'
    | 'pending_permissions'
    | 'acp_channel_down'
    | 'acp_channel_quarantined'
    | 'preflight_error'
    | 'mcp_budget_warning'
    | 'mcp_budget_exhausted'
    | 'rate_limit_hits'
    | 'oauth_unauthorized_attempt'
    | 'oauth_probe_spike'
    | 'oauth_provider_error'
    | 'oauth_session_evicted'
    | 'workspace_status_unavailable'
    | 'channel_worker_exited'
    | 'channel_worker_partial_connect'
    | 'channel_restore_failed'
    | 'daemon_runtime_starting'
    | 'daemon_runtime_failed'
    | 'daemon_log_degraded'
    | 'daemon_memory_pressure'
    | 'daemon_host_memory_high'
    | 'daemon_host_memory_critical'
    | 'daemon_disk_low'
    | 'daemon_disk_critical'
    | 'daemon_fd_high'
    | 'daemon_fd_critical'
    | 'daemon_inotify_high'
    | 'daemon_inotify_critical'
    | 'daemon_process_tree_memory_high'
    | 'daemon_process_tree_memory_critical'
    | 'daemon_acp_rpc_timeouts_high'
    | 'system_overloaded'
    | 'native_scanner_unavailable';
  severity: IssueSeverity;
  message: string;
  section?: string;
}

export interface ParseDaemonStatusDetailResult {
  ok: boolean;
  detail?: DaemonStatusDetail;
}

export interface ParseDaemonStatusIncludeMetricsResult {
  ok: boolean;
  includeMetrics?: boolean;
}

export type ParseDaemonStatusQueryResult =
  | {
      ok: true;
      detail: DaemonStatusDetail;
      includeMetrics: boolean;
      metricsSince?: number;
      workspace?: string;
    }
  | {
      ok: false;
      error: string;
      code:
        | 'invalid_detail'
        | 'invalid_metrics'
        | 'invalid_metrics_since'
        | 'invalid_workspace'
        | 'workspace_requires_full_detail';
    };

export interface BuildDaemonStatusOptions {
  opts: ServeOptions;
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspaceRegistry?: WorkspaceRegistry;
  workspace: DaemonWorkspaceService;
  /**
   * Active, trusted workspace runtime selected by `?detail=full&workspace=`.
   * When absent, every full workspace diagnostic reads the primary runtime.
   */
  workspaceTarget?: WorkspaceRuntime;
  daemonLog?: DaemonLogger;
  qwenCodeVersion?: string;
  acpHandle?: AcpHttpHandle;
  rateLimiter?: RateLimiterInstance;
  getRestSseActive: () => number;
  getStreamOccupancy: () => StreamOccupancySnapshot;
  features: readonly string[];
  protocolVersions: ServeProtocolVersions;
  supportedDeviceFlowProviders: readonly string[];
  deviceFlowRegistry: DeviceFlowRegistry;
  sessionShellCommandEnabled: boolean;
  oauthEnabled?: boolean;
  getOAuthSecurityIssues?: () => readonly DaemonStatusIssue[];
  startup?: DaemonStartupSnapshot;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getSlowRoutes?: () => DaemonSlowRouteSummary[];
  getTurnTiming?: () => DaemonTurnTimingSummary;
  /** When false, omit `runtime.metrics` (`series`, `slowRoutes`, `turnTiming`). Defaults to true. */
  includeMetrics?: boolean;
  /**
   * Optional timestamp (ms); returns only `runtime.metrics.series` buckets with `t > metricsSince`.
   * Without it, `summary` keeps only the latest bucket while `full` keeps the entire series.
   */
  metricsSince?: number;
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot | undefined;
  /** Returns undefined when no policy was built — direct-embed, or no budget. */
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
  getNativeScannerHealth?: () => DaemonStatusNativeScanner;
  getCleanupSnapshot?: () => DaemonCleanupSnapshot | undefined;
}

export interface DaemonStatusNativeScanner {
  available: boolean;
  disabled: boolean;
  /**
   * Whether this release ships a prebuilt session-scan for the daemon's
   * OS/arch. False means the OS/arch is outside the native platform matrix
   * (e.g. freebsd), not a degraded install of a supported target.
   */
  sessionScanShipped: boolean;
  expectedPackage?: string;
  unavailableReason?: SessionScannerUnavailableReason;
  retired?: true;
  retiredReason?: string;
}

function formatNativeScannerUnavailableMessage(
  health: DaemonStatusNativeScanner,
): string {
  const reason: SessionScannerUnavailableReason =
    health.unavailableReason ??
    (health.retired ? 'retired' : 'missing_package');
  switch (reason) {
    case 'env_override':
      return 'Native session-scan helper override (QWEN_SESSION_SCAN_BIN) could not be resolved; falling back to JavaScript scanners.';
    case 'retired':
      return health.retiredReason
        ? `Native session-scan helper was retired at runtime (${health.retiredReason}); falling back to JavaScript scanners.`
        : 'Native session-scan helper was retired at runtime; falling back to JavaScript scanners.';
    case 'missing_package':
      return health.expectedPackage
        ? `Native session-scan helper (${health.expectedPackage}) is unavailable; falling back to JavaScript scanners.`
        : 'Native session-scan helper is unavailable; falling back to JavaScript scanners.';
    default: {
      const exhaustive: never = reason;
      return `Native session-scan helper is unavailable (${String(exhaustive)}); falling back to JavaScript scanners.`;
    }
  }
}

export function summarizeNativeScannerHealth(
  health?: DaemonStatusNativeScanner,
):
  | { nativeScanner: DaemonStatusNativeScanner; issue?: DaemonStatusIssue }
  | undefined {
  if (!health) return undefined;
  const nativeScanner: DaemonStatusNativeScanner = {
    available: health.available,
    disabled: health.disabled,
    sessionScanShipped: health.sessionScanShipped,
    ...(health.expectedPackage
      ? { expectedPackage: health.expectedPackage }
      : {}),
    ...(!health.available && !health.disabled && health.unavailableReason
      ? { unavailableReason: health.unavailableReason }
      : {}),
    ...(health.retired ? { retired: true } : {}),
    ...(health.retiredReason ? { retiredReason: health.retiredReason } : {}),
  };
  if (!health.available && !health.disabled && health.sessionScanShipped) {
    return {
      nativeScanner,
      issue: {
        code: 'native_scanner_unavailable',
        severity: 'warning',
        message: formatNativeScannerUnavailableMessage(nativeScanner),
      },
    };
  }
  return { nativeScanner };
}

interface DaemonStatusSection<T> {
  status: SectionStatus;
  durationMs: number;
  summary?: SectionSummary;
  data?: T;
  error?: {
    kind: 'timeout' | 'error';
    message: string;
  };
}

type WorkspaceStatusSection = DaemonStatusSection<unknown>;

export interface DaemonStatusWorkspaceTarget {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
}

interface FullDaemonStatus {
  processOwnership?: Array<
    NonNullable<BridgeDaemonStatusSnapshot['legacyWorkers']>[number] & {
      workspaceCwd: string;
    }
  >;
  sessions: BridgeDaemonStatusSnapshot['sessions'];
  acpMounts: AcpHttpSnapshot['mounts'];
  acpConnections: AcpHttpSnapshot['connections'];
  workspace: Record<string, WorkspaceStatusSection>;
  /** Present when `?workspace=` selected the full diagnostics target. */
  workspaceTarget?: DaemonStatusWorkspaceTarget;
  auth: {
    supportedDeviceFlowProviders: string[];
    pendingDeviceFlowCount: number;
  };
}

interface WorkspaceBridgeStatusSnapshot {
  workspaceCwd: string;
  internal?: boolean;
  snapshot: BridgeDaemonStatusSnapshot;
  lastActivity: number | null;
}

interface DaemonStatusSecurity {
  tokenConfigured: boolean;
  requireAuth: boolean;
  loopbackBind: boolean;
  allowOriginConfigured: boolean;
  allowOriginMode: string;
  sessionShellCommandEnabled: boolean;
  oauthEnabled?: boolean;
  canAcknowledgeOAuthAlerts?: boolean;
}

interface DaemonStatusLimits {
  maxRegisteredWorkspaces: number;
  maxChannelControlWorkspaces?: number;
  maxSessions: number | null;
  maxTotalSessions: number | null;
  maxPendingPromptsPerSession: number | null;
  listenerMaxConnections: number | null;
  /**
   * Effective admission cap for concurrent long-lived streams across every
   * surface (`runtime.transport.streamOccupancy.total` is the live
   * occupancy; `restSseActive` remains the REST event surface alone).
   * `null` = unlimited (listener cap disabled, or explicit opt-out).
   */
  maxSseConnections?: number | null;
  /**
   * Per-listener admission clamps paired with `maxSseConnections`
   * (issue #17554). Each pairing listener keeps its own short-request
   * headroom; `null` = unlimited. Additive — older daemons omit it.
   */
  maxSseConnectionsPerListener?: Record<ListenerKind, number | null>;
  eventRingSize: number;
  eventRingMaxBytes: number;
  compactedReplayMaxBytes: number;
  maxJournalEvents: number;
  maxJournalBytes: number;
  promptDeadlineMs: number | null;
  writerIdleTimeoutMs: number | null;
  channelIdleTimeoutMs: number;
  sessionIdleTimeoutMs: number;
  sessionPromptSettledCloseGraceMs: number;
  maxSessionsPerChild?: number | null;
  acpConnectionCap: number | null;
  acpPreAttachMaxFramesPerStream: number | null;
  acpPreAttachMaxFramesPerConnection: number | null;
  acpPreAttachMaxFramesGlobal: number | null;
  acpPreAttachMaxPayloadBytesPerConnection: number | null;
  acpPreAttachMaxPayloadBytesGlobal: number | null;
  /**
   * The daemon's resolved memory figures and child policy. `null` on paths
   * that resolve none, such as direct-embed bridges.
   */
  memory: DaemonStatusMemoryLimits | null;
}

export interface DaemonStatusMemoryLimits {
  /**
   * True only when managed child-count admission and the fixed old-space
   * ceiling are both applied. Does not bound total process RSS. Adaptive
   * journal growth is reported separately under `journalGrowth`.
   */
  enforced: boolean;
  /**
   * Adaptive live-journal growth derived from this budget: session caps really do
   * grow within this pool mid-turn (per-session effective limits appear on
   * each session diagnostic in `detail=full`). `null` when growth is
   * disabled (an operator-pinned journal cap, or a budget that leaves no
   * usable pool). The pool is owned daemon-wide: every workspace bridge
   * accounts its sessions against the same single aggregate.
   */
  journalGrowth: {
    poolBytes: number;
    hardCapBytes: number;
    baselineMaxEvents: number;
    baselineMaxBytes: number;
  } | null;
  /**
   * The fixed per-child heap partition, applied only under `enforce`.
   * `null` when no policy was built.
   */
  childHeap: {
    mode: ChildHeapMode;
    admissionEnforced: boolean;
    /**
     * Children the pool could host at once. 0 when no partition can be
     * modeled — either the pool cannot cover one child at the minimum heap,
     * or the ceiling would land under that minimum once capped at today's
     * host-derived one. `null` under `off`, which models nothing and so is
     * not the same claim as a pool that hosts zero children.
     */
    maxConcurrentChildren: number | null;
    /**
     * What each receives under `enforce`. Never 0 and never below
     * `modeled.minChildHeapMb`; `null` instead, both under `off` and wherever
     * the partition cannot be modeled within that floor.
     */
    perChildCeilingMb: number | null;
    /**
     * Spawns that would have exceeded `maxConcurrentChildren`. Admission
     * pressure only: 0 does **not** prove the workload fits the ceiling.
     * Under `observe` and `admit`, children retain the legacy heap arguments.
     *
     * Two known sources of counts that are not capacity pressure: a channel
     * swap on a daemon already at `maxConcurrentChildren` books one, because
     * the terminating child is counted until it exits; and on a host too
     * small to model a partition this equals the total ACP spawn count, with
     * `insufficientMemory` as the field that says why.
     */
    refusals: number;
  } | null;
  /** What was asked for: the flag value, or half of available memory. */
  configuredBudgetMb: number;
  /** `configured` capped at resolved cgroup/host memory. */
  effectiveBudgetMb: number;
  budgetSource: 'flag' | 'derived';
  /** Cgroup limit when one applies, otherwise host total. */
  availableMemoryMb: number;
  availableMemorySource: 'constrained' | 'host';
  insufficientMemory: boolean;
  /**
   * Derived memory model used to calculate child-count admission and the
   * fixed old-space ceiling. These values do not reserve physical memory.
   */
  modeled: {
    rootReserveMb: number;
    childPoolMb: number;
    minChildHeapMb: number;
    maxChildHeapMb: number;
    /**
     * A conservative model of the ceiling an ACP child receives today, with no
     * budget involved. Re-derived rather than observed, so it can sit below
     * the figure a child actually receives (see the spawn-path divergences).
     */
    legacyChildCeilingMb: number;
  };
}

export function toDaemonStatusMemoryLimits(
  budget: DaemonMemoryBudget | undefined,
  childHeap?: ChildHeapPolicySnapshot,
  journalGrowth?: DaemonStatusMemoryLimits['journalGrowth'],
  admissionEnforced = false,
): DaemonStatusMemoryLimits | null {
  if (!budget) return null;
  return {
    enforced: admissionEnforced && childHeap?.mode === 'enforce',
    journalGrowth: journalGrowth ?? null,
    childHeap: childHeap
      ? {
          mode: childHeap.mode,
          admissionEnforced,
          maxConcurrentChildren: childHeap.maxConcurrentChildren,
          perChildCeilingMb: childHeap.perChildCeilingMb,
          refusals: childHeap.refusals,
        }
      : null,
    configuredBudgetMb: budget.configuredBudgetMb,
    effectiveBudgetMb: budget.effectiveBudgetMb,
    budgetSource: budget.budgetSource,
    availableMemoryMb: budget.availableMemoryMb,
    availableMemorySource: budget.availableMemorySource,
    insufficientMemory: budget.insufficientMemory,
    modeled: {
      rootReserveMb: budget.rootReserveMb,
      childPoolMb: budget.childPoolMb,
      minChildHeapMb: MIN_CHILD_HEAP_MB,
      maxChildHeapMb: MAX_CHILD_HEAP_MB,
      legacyChildCeilingMb: budget.legacyChildCeilingMb,
    },
  };
}

export type DaemonStatusQuarantinedChannel = Omit<
  BridgeChannelQuarantineSnapshot,
  'startedAt' | 'drainDeadlineAt'
> & {
  workspaceCwd?: string;
  internal?: boolean;
  startedAt: string | null;
  drainDeadlineAt: string | null;
};

interface DaemonStatusRuntime {
  loading?: boolean;
  error?: string;
  sessions: { active: number; admissionInFlight?: number };
  permissions: {
    pending: number;
    policy: string;
  };
  channel: {
    live: boolean;
    quarantinedCount?: number;
    quarantined?: DaemonStatusQuarantinedChannel[];
  };
  channelWorker: ChannelWorkerSnapshot;
  /**
   * Per-workspace channel workers on a multi-workspace daemon. Additive to
   * `channelWorker` (which stays as the primary workspace snapshot). Absent on
   * single-workspace daemons.
   */
  channelWorkers?: ChannelWorkerGroupSnapshot[];
  transport: {
    restSseActive: number;
    /**
     * Listener-slot occupancy across every long-lived stream surface
     * (issue #17554), broken down by surface and by listener. Includes
     * ACP WebSocket connections: the gauge measures slots, not frames.
     * Additive — older daemons omit it.
     */
    streamOccupancy?: StreamOccupancySnapshot;
    acp: {
      enabled: boolean;
      connections: number;
      connectionStreams: number;
      sessionStreams: number;
      sseStreams: number;
      wsStreams: number;
      pendingClientRequests: number;
      preAttach: {
        bufferedConnectionFrames: number;
        bufferedSessionFrames: number;
        pendingDeliveryFrames: number;
        usedFrames: number;
        usedBytes: number;
        highWaterFrames: number;
        highWaterBytes: number;
        guardFailures: number;
      };
    };
  };
  rateLimit: {
    enabled: boolean;
    rejectedSinceStart: Record<RateLimitTier, number>;
  };
  /**
   * Live counts against the resolved memory budget, and what a per-child share
   * would come to at each count. The shares are advisory: nothing applies
   * them, and the gap between the registered and live figures is the reason a
   * capacity policy has to key on live children rather than registrations.
   * Absent when no budget resolved.
   */
  memory?: DaemonStatusRuntimeMemory;
  cleanup?: DaemonCleanupSnapshot;
  /**
   * Load-based fresh-session admission state. `enabled: false` when the
   * operator passed `--no-load-admission`; `overloaded` is the cached
   * monitor verdict that refuses new child spawns with 503
   * `system_overloaded`. Live sessions and the control plane are never
   * gated by it.
   */
  loadAdmission?: LoadAdmissionSnapshot;
  hostMemory?: HostMemorySnapshot;
  diskSpace?: DiskSpaceSnapshot;
  hostResources?: HostResourceLimitsSnapshot;
  nativeScanner?: DaemonStatusNativeScanner;
  perf?: DaemonPerfSnapshot;
  /**
   * Rolling per-interval activity series backing the Daemon Status charts
   * (requests, latency, tokens, memory over time). Optional/additive to v=1:
   * absent when the daemon predates it or the sampler has not sealed a bucket
   * yet. Ordered oldest→newest.
   */
  metrics?: {
    series: DaemonMetricsBucket[];
    slowRoutes?: DaemonSlowRouteSummary[];
    turnTiming?: DaemonTurnTimingSummary;
  };
  activity: {
    activePrompts: number;
    pendingPrompts: number;
    queuedPrompts: number;
    runningBackgroundTaskSessions?: number;
    backgroundOnlySessions?: number;
    hasInspectableBackgroundSessions?: boolean;
    lastActivityAt: string | null;
    idleSinceMs: number | null;
  };
  process: NodeJS.MemoryUsage;
}

interface DaemonStatusRuntimeMemory {
  /**
   * Registration count: every non-removed workspace entry, including ones
   * mid-drain, mid-replacement, or blocked. Registration is not allocation, so
   * this can exceed the live child count and is unsafe to divide the pool by.
   */
  registeredWorkspaces: number;
  /**
   * Daemon-managed ACP children with a live (non-dying) channel, including
   * transitioning or blocked entries. Excludes a workspace whose kill has
   * started (dying channel) even if the child process has not exited yet.
   * Deliberately narrow — it also excludes channel workers, MCP descendants,
   * and spawn reservations that have not attached, so a later admission policy
   * cannot mistake it for a process-tree count. Such a policy will additionally
   * need an in-flight spawn count to admit without racing.
   */
  activeAcpChildren: number;
  committedAcpChildren: number | null;
  /**
   * Which children the daemon's RSS sampling covers: every ACP child with a
   * live channel, i.e. the same set `activeAcpChildren` counts. Still not
   * process-tree observation — channel workers and the children's own MCP
   * descendants report nothing (see `children`).
   *
   * Sampling is driven by an active SSE/WS watcher and, under sharding, by
   * shard selection itself (a selection that finds no fresh reading fires a
   * refresh that warms subsequent selections). With neither, `children.sampled`
   * falls to 0 even though children are live. The drop is not instant: after
   * the last driver stops, each reading persists until it ages out of the
   * staleness window (~30s).
   */
  childRssCoverage: 'active_children';
  /**
   * Aggregate RSS across the children `childRssCoverage` names.
   *
   * Read it as a floor and an over-count at the same time. Over, because
   * summing per-process RSS double-counts pages the children share (the node
   * binary, libc). Under, because each child reports only its own process —
   * MCP servers it spawned are invisible here, and channel workers have no
   * reporting path at all. It is not "the daemon tree's memory".
   */
  children: {
    /**
     * Sum over children that produced a reading. When `sampled` is below the
     * sibling `activeAcpChildren`, this is a floor rather than a total.
     */
    rssBytes: number;
    /**
     * How many children contributed. The denominator is `activeAcpChildren`,
     * deliberately not repeated here. 0 with live children means nothing was
     * measured — either no watcher is gating the sampler open, or the daemon
     * was built without a workspace registry to enumerate.
     */
    sampled: number;
    /**
     * Age of the oldest reading in the sum, so a caller can tell how far apart
     * its parts were taken. `null` when nothing was sampled — and also when
     * every contributor predates the field, so `null` never means "fresh".
     */
    oldestReadingAgeMs: number | null;
    /**
     * Lifetime V8 old-generation high-water marks across the sampled children,
     * as a **maximum, not a sum**. A heap ceiling applies per child, and the
     * peaks were reached at different times, so a total answers no question
     * anybody has; each field is an independent maximum, not a portrait of
     * one child. A per-child ceiling is judged against each axis on its own.
     *
     * `null` — never a zeroed object — when no sampled child reported. The
     * gating on `childRssCoverage` makes this the common case rather than an
     * edge one: with no SSE/WS watcher attached the daemon takes no sample at
     * all while children keep running. Publishing zeros there would assert
     * that no child needs any heap.
     *
     * Observational. Nothing in this block sizes a child or refuses a spawn;
     * `limits.memory.enforced` reports whether the modeled child ceiling is
     * currently applied.
     */
    heap: {
      /** Committed high-water. Rises with the ceiling the child was given, so
       *  it bounds what the workload needs rather than stating it. */
      peakOldGenerationBytes: number;
      /** Retained-after-major-GC high-water, independent of the ceiling. The
       *  figure able to say a child cannot fit one. */
      peakLiveSetBytes: number;
      /** `total_heap_size` high-water. Includes the young generation. */
      peakTotalHeapBytes: number;
      majorGcCount: number;
      majorGcMs: number;
      /**
       * Union across the sampled children of heap spaces none of them could
       * classify. Non-empty means the byte figures are incomplete and must not
       * be read as a full measurement — a V8 taxonomy change is the way this
       * goes wrong, and it under-counts, making a child look like it fits.
       */
      unclassifiedSpaceNames: string[];
      /**
       * How many of `children.sampled` contributed a heap report. Below
       * `sampled` when some children predate the fields, so the maxima above
       * cover only part of the sampled set.
       */
      reported: number;
    } | null;
  };
  /**
   * Modeled per-child shares. Advisory; nothing applies them. Each is capped
   * at the legacy child ceiling, and floored at the minimum child heap only
   * when the ceiling allows — on a small host the ceiling sits below the
   * floor, so share x count can exceed the child pool. Read a share as
   * advisory, not a partition of the pool.
   */
  modeled: {
    /** `null` when no workspace is registered — there is no share to divide. */
    recommendedShareAtRegisteredMb: number | null;
    /** `null` when no ACP child is active — there is no share to divide. */
    recommendedShareAtActiveMb: number | null;
  };
  /**
   * The daemon root's own memory pressure. Reported in both modes; only
   * `observe` also raises a status issue from it. Covers the root process
   * alone: these figures are `process.memoryUsage()` of this process, so a
   * daemon whose children are the ones growing still reports `normal`.
   * Compare against `children.rssBytes` to see that gap.
   *
   * The computed shape is referenced rather than restated so the two cannot
   * drift: a field added or renamed in `daemon-memory-pressure.ts` would not
   * be caught by a hand copy, since spreading an object with an extra property
   * is not an excess-property error. `availableBytes` is the same figure as
   * `limits.memory.availableMemoryMb`, repeated here in bytes so the ratio can
   * be checked without cross-referencing.
   *
   * `treePressure` below is the additive process-tree reading (root plus
   * sampled ACP children); this field remains root-only.
   *
   * Nested here rather than at `runtime`, so it is absent whenever no budget
   * resolved — even though the heap half of the signal needs no budget. That
   * reaches direct-embed callers, and also the bootstrap `/daemon/status`
   * route — which omits `runtime.memory` wholesale even though the budget is
   * resolved before the bootstrap app exists, so `limits.memory` is populated
   * there while `pressure` is not. That window is not only startup: a daemon
   * whose runtime fails to start keeps serving the bootstrap app for its
   * lifetime, which is exactly when the reading would explain the most. Do
   * not write a client against "budget resolved implies pressure present".
   * Hoisting it out would restructure the block for a path that does not need
   * the reading.
   */
  pressure: DaemonMemoryPressure & { mode: 'off' | 'observe' };
  /**
   * Daemon root plus sampled ACP children RSS, classified against the same
   * denominator as `pressure`. Present only when at least one child
   * contributed a reading; see `coverageComplete` for whether the sum is a
   * floor. `pressure` remains root-only.
   */
  treePressure?: DaemonTreeMemoryPressure;
}

export interface DaemonPipeStatsSnapshot {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

export interface DaemonPerfSnapshot {
  eventLoop: {
    meanMs: number;
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  promptQueueWait: {
    count: number;
    meanMs: number;
    maxMs: number;
    lastMs: number | null;
  };
  pipe: {
    inbound: DaemonPipeStatsSnapshot;
    outbound: DaemonPipeStatsSnapshot;
  };
}

export interface DaemonStatusResponse {
  v: 1;
  detail: 'summary' | 'full';
  generatedAt: string;
  status: DaemonStatusLevel;
  issues: DaemonStatusIssue[];
  daemon: StatusRecord & {
    pid: number;
    uptimeMs: number;
    mode: ServeOptions['mode'];
    workspaceCwd: string;
    runId?: string;
    logMode?: DaemonLogMode;
    logHealth?: DaemonLogHealth;
    logIssues?: readonly DaemonLogIssue[];
    logDroppedRecords?: number;
    logDroppedBytes?: number;
  };
  security: DaemonStatusSecurity;
  limits: DaemonStatusLimits;
  workspaces?: Array<{
    id: string;
    cwd: string;
    displayName?: string;
    primary: boolean;
    trusted: boolean;
  }>;
  capabilities: {
    protocolVersions: ServeProtocolVersions;
    features: string[];
  };
  runtime: DaemonStatusRuntime;
  full?: FullDaemonStatus;
}

class SectionTimeoutError extends Error {
  constructor(
    readonly section: string,
    readonly timeoutMs: number,
  ) {
    super(`${section} status timed out after ${timeoutMs}ms`);
    this.name = 'SectionTimeoutError';
  }
}

export function parseDaemonStatusDetail(
  raw: unknown,
): ParseDaemonStatusDetailResult {
  if (raw === undefined) return { ok: true, detail: 'summary' };
  if (raw === 'health' || raw === 'summary' || raw === 'full') {
    return { ok: true, detail: raw };
  }
  return { ok: false };
}

export function parseDaemonStatusIncludeMetrics(
  raw: unknown,
): ParseDaemonStatusIncludeMetricsResult {
  if (raw === undefined || raw === '1' || raw === 'true') {
    return { ok: true, includeMetrics: true };
  }
  if (raw === '0' || raw === 'false') {
    return { ok: true, includeMetrics: false };
  }
  return { ok: false };
}

export function parseDaemonStatusQuery(
  query: Record<string, unknown>,
): ParseDaemonStatusQueryResult {
  const detail = parseDaemonStatusDetail(query['detail']);
  if (!detail.ok || !detail.detail) {
    return {
      ok: false,
      error: 'detail must be one of: health, summary, full',
      code: 'invalid_detail',
    };
  }
  const metrics = parseDaemonStatusIncludeMetrics(query['metrics']);
  if (!metrics.ok || metrics.includeMetrics === undefined) {
    return {
      ok: false,
      error: 'metrics must be one of: 0, 1, false, true',
      code: 'invalid_metrics',
    };
  }
  const metricsSince = parseDaemonStatusMetricsSince(query['metricsSince']);
  if (!metricsSince.ok) {
    return {
      ok: false,
      error: 'metricsSince must be a non-negative finite integer',
      code: 'invalid_metrics_since',
    };
  }
  const rawWorkspace = query['workspace'];
  let workspace: string | undefined;
  if (rawWorkspace !== undefined) {
    if (typeof rawWorkspace !== 'string' || rawWorkspace.trim() === '') {
      return {
        ok: false,
        error: 'workspace must be a non-empty workspace id or absolute path',
        code: 'invalid_workspace',
      };
    }
    if (detail.detail !== 'full') {
      return {
        ok: false,
        error: 'workspace is only supported with detail=full',
        code: 'workspace_requires_full_detail',
      };
    }
    workspace = rawWorkspace.trim();
  }
  return {
    ok: true,
    detail: detail.detail,
    includeMetrics: metrics.includeMetrics,
    ...(metricsSince.metricsSince !== undefined
      ? { metricsSince: metricsSince.metricsSince }
      : {}),
    ...(workspace !== undefined ? { workspace } : {}),
  };
}

export async function buildDaemonStatusResponse(
  detail: 'health',
  input: BuildDaemonStatusOptions,
): Promise<DaemonStatusHealthResponse>;
export async function buildDaemonStatusResponse(
  detail: 'summary' | 'full',
  input: BuildDaemonStatusOptions,
): Promise<DaemonStatusResponse>;
export async function buildDaemonStatusResponse(
  detail: DaemonStatusDetail,
  input: BuildDaemonStatusOptions,
): Promise<DaemonStatusResponse | DaemonStatusHealthResponse>;
export async function buildDaemonStatusResponse(
  detail: DaemonStatusDetail,
  input: BuildDaemonStatusOptions,
): Promise<DaemonStatusResponse | DaemonStatusHealthResponse> {
  const daemonLogStatus = input.daemonLog?.getStatus();
  const bridgeSnapshot = input.bridge.getDaemonStatusSnapshot();
  const lastActivity = input.bridge.lastActivityAt ?? null;
  const workspaceRuntimes = input.workspaceRegistry?.list();
  const aggregateRuntimes =
    input.workspaceRegistry?.listAll?.() ?? workspaceRuntimes;
  const workspaceSnapshots: WorkspaceBridgeStatusSnapshot[] =
    aggregateRuntimes?.map((runtime) => ({
      workspaceCwd: runtime.workspaceCwd,
      internal: isInternalWorkspaceRuntime(runtime),
      snapshot:
        runtime.bridge === input.bridge
          ? bridgeSnapshot
          : runtime.bridge.getDaemonStatusSnapshot(),
      lastActivity:
        runtime.bridge === input.bridge
          ? lastActivity
          : (runtime.bridge.lastActivityAt ?? null),
    })) ?? [
      {
        workspaceCwd: input.boundWorkspace,
        snapshot: bridgeSnapshot,
        lastActivity,
      },
    ];
  const aggregatedSessionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.sessionCount,
    0,
  );
  const aggregatedPendingPermissionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.pendingPermissionCount,
    0,
  );
  const aggregatedChannelLive = workspaceSnapshots.some(
    (item) => item.snapshot.channelLive,
  );
  // Aggregate quarantined channels across every managed runtime (matching
  // `GET /health?deep=1` and `runtime.memory`), so a draining, transitioning,
  // or blocked workspace holding a quarantined or exit-unverified channel stays
  // visible in `/daemon/status` rather than disappearing while `/health?deep=1`
  // returns 503. Reuse already-sampled bridge snapshots to keep one snapshot
  // read per active runtime.
  const sampledSnapshotsByBridge = new Map<
    AcpSessionBridge,
    BridgeDaemonStatusSnapshot
  >([[input.bridge, bridgeSnapshot]]);
  if (aggregateRuntimes) {
    aggregateRuntimes.forEach((runtime, index) => {
      sampledSnapshotsByBridge.set(
        runtime.bridge,
        workspaceSnapshots[index]!.snapshot,
      );
    });
  }
  const quarantineRuntimes =
    input.workspaceRegistry?.listManaged?.() ?? aggregateRuntimes;
  const quarantinedEntries: QuarantinedChannelEntry[] = quarantineRuntimes
    ? quarantineRuntimes.flatMap((runtime, workspaceIndex) => {
        const sampled = sampledSnapshotsByBridge.get(runtime.bridge);
        const channels =
          sampled !== undefined
            ? (sampled.quarantinedChannels ?? [])
            : (runtime.bridge.getQuarantinedChannels?.() ??
              runtime.bridge.getDaemonStatusSnapshot().quarantinedChannels ??
              []);
        const internal = isInternalWorkspaceRuntime(runtime);
        return channels.map((channel) => ({
          workspaceIndex,
          workspaceCwd: runtime.workspaceCwd,
          internal,
          channel,
        }));
      })
    : (bridgeSnapshot.quarantinedChannels ?? []).map((channel) => ({
        workspaceIndex: 0,
        workspaceCwd: input.boundWorkspace,
        internal: false,
        channel,
      }));
  const aggregatedQuarantinedChannels: DaemonStatusQuarantinedChannel[] =
    quarantinedEntries.map(({ workspaceCwd, internal, channel }) => ({
      ...(internal ? { internal: true } : { workspaceCwd }),
      channelId: channel.channelId,
      reason: channel.reason,
      startedAt:
        channel.startedAt !== null
          ? new Date(channel.startedAt).toISOString()
          : null,
      drainDeadlineAt:
        channel.drainDeadlineAt !== null
          ? new Date(channel.drainDeadlineAt).toISOString()
          : null,
      exitUnverified: channel.exitUnverified,
      ...(channel.executionEngine
        ? { executionEngine: channel.executionEngine }
        : {}),
    }));
  const memoryBudget = input.opts.daemonMemoryBudget;
  let runtimeMemory: DaemonStatusRuntimeMemory | undefined;
  if (memoryBudget) {
    // Count the live (non-dying) channels of managed runtimes, not what is
    // merely active-state. `list()` (active-state only) drops workspaces
    // mid-replacement or blocked, which would under-report children in exactly
    // the window an admission policy must not treat as free capacity.
    // `listManaged()` is the managed set; `listEntries()` is the registration
    // count. A workspace whose kill has started but whose child has not exited
    // is excluded (dying channel); registered-but-dormant workspaces have no
    // live child, so the registered count remains unsafe to divide by. A
    // paired runtime holds up to one live child per engine.
    const managedRuntimes = input.workspaceRegistry
      ? dedupeManagedRuntimesByBridge(input.workspaceRegistry.listManaged())
      : undefined;
    const liveChildren = (runtime: WorkspaceRuntime): number =>
      runtime.bridge.liveChannelCount ??
      (runtime.bridge.isChannelLive() ? 1 : 0);
    const activeAcpChildCount = managedRuntimes
      ? managedRuntimes.reduce((sum, runtime) => sum + liveChildren(runtime), 0)
      : workspaceSnapshots.filter((item) => item.snapshot.channelLive).length;
    const registeredWorkspaceCount = input.workspaceRegistry
      ? (
          input.workspaceRegistry.listAllEntries?.() ??
          input.workspaceRegistry.listEntries()
        ).length
      : workspaceSnapshots.length;
    // Summed in the SAME synchronous pass that produced `activeAcpChildCount`
    // above, over the same array. Keep it that way: an `await` slipped between
    // them would not break `sampled <= activeAcpChildren` — a child that dies
    // drops out of the sum, and one that starts has no cached reading yet — it
    // would instead make the two figures describe different instants, so the
    // gap between them would quietly absorb children that came or went while
    // the response was being built. That gap is the entire reason `sampled` is
    // reported, and no assertion would catch it going wrong.
    let childRssBytesTotal = 0;
    let childRssSampled = 0;
    let oldestChildReadingAgeMs: number | null = null;
    // Maxima, not running totals — see the `heap` field docs. `heapReported`
    // is tracked separately from `childRssSampled` because a sampled child
    // that predates the fields contributes rss but no heap.
    let heapReported = 0;
    let peakOldGenerationBytes = 0;
    let peakLiveSetBytes = 0;
    let peakTotalHeapBytes = 0;
    let heapMajorGcCount = 0;
    let heapMajorGcMs = 0;
    const heapUnclassified = new Set<string>();
    for (const runtime of managedRuntimes ?? []) {
      // Gate on the same predicate `activeAcpChildCount` used, rather than
      // trusting `getChildResourceSnapshot` to return nothing for a dead
      // channel. It does today, but that is another package's internal, and
      // leaning on it would make `sampled <= activeAcpChildren` — the one
      // thing this block promises — hold by coincidence instead of by
      // construction.
      const children = liveChildren(runtime);
      if (children === 0) continue;
      const snapshot = runtime.bridge.getChildResourceSnapshot?.();
      if (!snapshot) continue;
      // Capped by the same count `activeAcpChildCount` added for this runtime.
      const sampled = Math.min(children, snapshot.children ?? 1);
      // Invalid readings must not count toward coverage or poison the sum.
      if (Number.isFinite(snapshot.rssBytes) && snapshot.rssBytes >= 0) {
        childRssBytesTotal += snapshot.rssBytes;
        childRssSampled += sampled;
      }
      // Absent on bridges predating the field; such a child still counts
      // toward the sum, it just cannot say how old its reading is.
      if (snapshot.ageMs !== undefined) {
        oldestChildReadingAgeMs = Math.max(
          oldestChildReadingAgeMs ?? 0,
          snapshot.ageMs,
        );
      }
      // Absent on a child spawned without the daemon marker or predating the
      // fields. Skipped rather than counted as zero, so `reported` stays an
      // honest denominator for the maxima.
      const heap = snapshot.heap;
      if (!heap) continue;
      heapReported += Math.min(sampled, snapshot.heapReported ?? 1);
      peakOldGenerationBytes = Math.max(
        peakOldGenerationBytes,
        heap.peakOldGenerationBytes,
      );
      peakLiveSetBytes = Math.max(peakLiveSetBytes, heap.peakLiveSetBytes);
      peakTotalHeapBytes = Math.max(
        peakTotalHeapBytes,
        heap.peakTotalHeapBytes,
      );
      heapMajorGcCount = Math.max(heapMajorGcCount, heap.majorGcCount);
      heapMajorGcMs = Math.max(heapMajorGcMs, heap.majorGcMs);
      // Union, not max: one child seeing an unknown space is enough to make
      // the aggregate incomplete, and naming which space is the whole point.
      for (const name of heap.unclassifiedSpaceNames) {
        heapUnclassified.add(name);
      }
    }
    const pressureMode = input.opts.memoryPressureMode ?? 'observe';
    // One reading for the two figures of a single ratio. Reading twice would
    // divide an rss and a heapUsed sampled at different instants.
    //
    // Deliberately not shared with `runtime.process` further down: a
    // `detail=full` request awaits the workspace sections between here and
    // there, so reusing this snapshot would silently change which instant that
    // pre-existing field reports. A second syscall is cheaper than a semantics
    // change to a field this PR is not about.
    const pressureMemory = process.memoryUsage();
    runtimeMemory = {
      registeredWorkspaces: registeredWorkspaceCount,
      activeAcpChildren: activeAcpChildCount,
      committedAcpChildren: input.getCommittedAcpChildCount?.() ?? null,
      childRssCoverage: 'active_children',
      children: {
        rssBytes: childRssBytesTotal,
        sampled: childRssSampled,
        oldestReadingAgeMs: oldestChildReadingAgeMs,
        // `null` on zero reporters, so an unmeasured daemon never publishes a
        // zeroed object that reads as "no child needs any heap".
        heap:
          heapReported > 0
            ? {
                peakOldGenerationBytes,
                peakLiveSetBytes,
                peakTotalHeapBytes,
                majorGcCount: heapMajorGcCount,
                majorGcMs: heapMajorGcMs,
                unclassifiedSpaceNames: [...heapUnclassified],
                reported: heapReported,
              }
            : null,
      },
      modeled: {
        recommendedShareAtRegisteredMb:
          registeredWorkspaceCount > 0
            ? recommendedChildShareMb(memoryBudget, registeredWorkspaceCount)
            : null,
        recommendedShareAtActiveMb:
          activeAcpChildCount > 0
            ? recommendedChildShareMb(memoryBudget, activeAcpChildCount)
            : null,
      },
      pressure: {
        ...computeDaemonMemoryPressure({
          rssBytes: pressureMemory.rss,
          heapUsedBytes: pressureMemory.heapUsed,
          // `availableMemoryMb`, not `effectiveBudgetMb`: pressure asks how
          // close this process is to being killed, and what kills it is the
          // cgroup limit or host memory. An operator's budget is a policy
          // number — exceeding it is not fatal, so classifying against it
          // would report `critical` for a daemon in no danger.
          // Note the unit change: the budget carries megabytes.
          availableBytes: memoryBudget.availableMemoryMb * 1024 * 1024,
        }),
        // After the spread, so the flag stays authoritative if the computed
        // shape ever grows a field of this name.
        mode: pressureMode,
      },
      ...(childRssSampled > 0
        ? {
            treePressure: computeDaemonTreeMemoryPressure({
              rootRssBytes: pressureMemory.rss,
              childrenRssBytes: childRssBytesTotal,
              childrenSampled: childRssSampled,
              activeAcpChildren: activeAcpChildCount,
              heapUsedBytes: pressureMemory.heapUsed,
              availableBytes: memoryBudget.availableMemoryMb * 1024 * 1024,
              availableMemorySource: memoryBudget.availableMemorySource,
            }),
          }
        : {}),
    };
  }
  const aggregatedLastActivity = workspaceSnapshots.reduce<number | null>(
    (latest, item) =>
      item.lastActivity !== null &&
      (latest === null || item.lastActivity > latest)
        ? item.lastActivity
        : latest,
    null,
  );
  const acpSnapshot = input.acpHandle?.registry.getSnapshot();
  // Aggregate across all mounts (primary + trusted secondaries) so the transport
  // summary matches the metrics sampler; the connection cap below stays
  // primary-scoped because it is the uniform per-mount cap.
  const acpAggregate = input.acpHandle?.getSnapshot();
  const rateLimitHits = input.rateLimiter?.getHitCounts() ?? zeroRateHits();
  let pendingPrompts = 0;
  let derivedQueuedPrompts = 0;
  let runningBackgroundTaskSessions = 0;
  let backgroundOnlySessions = 0;
  let hasInspectableBackgroundSessions = false;
  const derivedQueuedPromptsByWorkspace: number[] = [];
  for (const [index, { snapshot, internal }] of workspaceSnapshots.entries()) {
    let derivedQueuedPromptsForWorkspace = 0;
    for (const session of snapshot.sessions) {
      if (session.hasRunningBackgroundTasks === true) {
        runningBackgroundTaskSessions += 1;
        if (!internal) hasInspectableBackgroundSessions = true;
        if (!session.hasActivePrompt) backgroundOnlySessions += 1;
      }
      pendingPrompts += session.pendingPromptCount;
      const sessionQueuedPrompts = Math.max(
        0,
        session.pendingPromptCount - (session.hasActivePrompt ? 1 : 0),
      );
      derivedQueuedPrompts += sessionQueuedPrompts;
      derivedQueuedPromptsForWorkspace += sessionQueuedPrompts;
    }
    derivedQueuedPromptsByWorkspace[index] = derivedQueuedPromptsForWorkspace;
  }
  const queuedPrompts =
    aggregateRuntimes?.reduce(
      (sum, runtime, index) =>
        sum +
        (runtime.bridge.pendingPromptTotal ??
          derivedQueuedPromptsByWorkspace[index] ??
          0),
      0,
    ) ??
    input.bridge.pendingPromptTotal ??
    derivedQueuedPrompts;
  const channelWorker = input.getChannelWorkerSnapshot?.() ?? {
    enabled: false,
    state: 'disabled',
    channels: [],
  };
  // Per-workspace worker list is multi-workspace only; single-workspace status
  // keeps the byte-identical `channelWorker` shape.
  const channelWorkers =
    (workspaceRuntimes?.length ?? 1) > 1
      ? input.getChannelWorkerSnapshots?.()
      : undefined;
  const totalAdmissionSnapshot = input.getTotalSessionAdmissionSnapshot?.();
  const loadAdmissionSnapshot = input.getLoadAdmissionSnapshot?.();
  // Stamp the observation, not the response: `detail=full` awaits workspace
  // diagnostics below, and a client arbitrating between a summary and a full
  // report by `generatedAt` would otherwise let a slow full report carrying an
  // older healthy load reading outrank a newer summary that observed overload.
  const generatedAt = new Date().toISOString();
  const issues: DaemonStatusIssue[] = [];
  let full: FullDaemonStatus | undefined;

  if (loadAdmissionSnapshot?.overloaded) {
    issues.push({
      code: 'system_overloaded',
      // `warning`, not `error`: same calibration caution as
      // `daemon_memory_pressure` — the thresholds are new, and the rollup
      // should not claim a daemon-wide error on their first deployments.
      severity: 'warning',
      message:
        `System overloaded (${loadAdmissionSnapshot.reason}); new sessions ` +
        'are paused until load subsides ' +
        `(load ratio ${
          loadAdmissionSnapshot.loadReadable === false
            ? 'n/a'
            : loadAdmissionSnapshot.loadRatio.toFixed(2)
        }, ` +
        `event-loop p99 ${Math.round(loadAdmissionSnapshot.eventLoopLagP99Ms)} ms).`,
    });
  }

  pushRuntimeIssues(
    issues,
    acpSnapshot,
    acpAggregate,
    rateLimitHits,
    input,
    channelWorker,
    channelWorkers,
    totalAdmissionSnapshot,
    workspaceSnapshots,
    quarantinedEntries,
  );
  // Only `observe` turns the level into an issue. `off` still reported the
  // figures above; what it withholds is the effect on `rollupStatus`, which
  // any one issue flips from `ok` to `warning`. The thresholds are inherited
  // from an interactive-CLI monitor and are not yet calibrated for a
  // long-running daemon, so a deployment that alerts on the top-level status
  // needs a way to take the reading without the verdict.
  if (
    runtimeMemory &&
    runtimeMemory.pressure.mode === 'observe' &&
    runtimeMemory.pressure.level !== 'normal'
  ) {
    const { level, ratio, source } = runtimeMemory.pressure;
    issues.push({
      code: 'daemon_memory_pressure',
      // `warning` at every level, including `critical`. An `error` severity
      // makes `rollupStatus` return `error` for the whole daemon, which is a
      // strong claim to stake on thresholds borrowed from an interactive-CLI
      // monitor and not yet calibrated here. The level itself is reported in
      // `runtime.memory.pressure`, so nothing is lost by keeping the rollup
      // at `warning` until the numbers have been checked against real
      // deployments — which is what this phase is for.
      severity: 'warning',
      // Name the denominator, not the numerator: "% of the rss limit" would
      // call the measured value a limit. `section` is omitted because every
      // other use of it names a workspace status section, and this is a
      // daemon-level concern — the same reason `daemon_log_degraded` omits it.
      // One decimal, not zero: at 0 decimals a ratio of 0.795 rounds to "80%"
      // while `level` still reads `hard`, and 80% is critical's documented
      // threshold. An oncall engineer comparing the two sees a contradiction
      // in the one feature whose whole purpose is trustworthy triage.
      message:
        `Daemon memory pressure is ${level} at ` +
        `${(ratio * 100).toFixed(1)}% of ` +
        `${source === 'heap' ? 'the V8 heap limit' : 'available memory'}.`,
    });
  }
  if (daemonLogStatus?.health === 'degraded') {
    issues.push({
      code: 'daemon_log_degraded',
      severity: 'warning',
      message:
        'Daemon file logging is degraded; inspect full status for details.',
    });
  }
  const nativeScannerStatus = summarizeNativeScannerHealth(
    input.getNativeScannerHealth?.(),
  );
  if (nativeScannerStatus?.issue) {
    // Keep SUMMARY_REDERIVED_ISSUE_CODES in the Web Shell DaemonStatusDialog
    // in sync with this code, so a summary poll clears it once healthy again.
    issues.push(nativeScannerStatus.issue);
  }
  const runtimeCleanup = input.getCleanupSnapshot?.();
  const hostMemorySnapshot = applyHostMemoryToIssues(
    issues,
    input.getHostMemorySnapshot,
  );
  const diskSpaceSnapshot = input.getDiskSpaceSnapshot?.();
  const diskSpaceIssue = buildDiskSpaceIssue(diskSpaceSnapshot);
  if (diskSpaceIssue) {
    // Keep SUMMARY_REDERIVED_ISSUE_CODES in the Web Shell DaemonStatusDialog
    // in sync with daemon_disk_low / daemon_disk_critical.
    issues.push(diskSpaceIssue);
  }
  const rawHostResourceLimitsSnapshot = input.getHostResourceLimitsSnapshot?.();
  const hostResourceLimitsSnapshot = rawHostResourceLimitsSnapshot?.enabled
    ? rawHostResourceLimitsSnapshot
    : undefined;
  if (hostResourceLimitsSnapshot) {
    issues.push(...buildHostResourceIssues(hostResourceLimitsSnapshot));
  }

  const activity: DaemonStatusRuntime['activity'] = {
    activePrompts:
      aggregateRuntimes?.reduce(
        (sum, runtime) => sum + (runtime.bridge.activePromptCount ?? 0),
        0,
      ) ??
      input.bridge.activePromptCount ??
      0,
    pendingPrompts,
    queuedPrompts,
    runningBackgroundTaskSessions,
    backgroundOnlySessions,
    hasInspectableBackgroundSessions,
    lastActivityAt:
      aggregatedLastActivity !== null
        ? new Date(aggregatedLastActivity).toISOString()
        : null,
    idleSinceMs:
      aggregatedLastActivity !== null
        ? Date.now() - aggregatedLastActivity
        : null,
  };

  if (detail === 'health') {
    return buildDaemonStatusHealthResponse({
      generatedAt,
      status: rollupStatus(issues),
      issues,
      qwenCodeVersion: input.qwenCodeVersion,
      runId: daemonLogStatus?.runId,
      activity,
      memoryPressure: runtimeMemory?.pressure,
      loadAdmission: loadAdmissionSnapshot,
      hostMemory: hostMemorySnapshot,
      diskSpace: diskSpaceSnapshot,
      hostResources: hostResourceLimitsSnapshot,
    });
  }

  if (detail === 'full') {
    full = await buildFullStatus(
      input,
      acpAggregate,
      workspaceSnapshots
        .filter((item) => item.internal !== true)
        .flatMap((item) => item.snapshot.sessions),
    );
    const workers = workspaceSnapshots.flatMap(
      ({ internal, workspaceCwd, snapshot }) =>
        internal
          ? []
          : (snapshot.legacyWorkers ?? []).map((worker) => ({
              ...worker,
              workspaceCwd,
            })),
    );
    const seen = new Set<number>([process.pid]);
    const conflicts = new Set<number>();
    for (const worker of workers) {
      for (const { pid } of [worker, ...(worker.shellRoots ?? [])]) {
        if (seen.has(pid)) conflicts.add(pid);
        seen.add(pid);
      }
    }
    full.processOwnership = workers
      .filter((worker) => !conflicts.has(worker.pid))
      .map((worker) => ({
        ...worker,
        shellRoots: worker.shellRoots?.filter(
          (root) => !conflicts.has(root.pid),
        ),
      }));
    pushFullIssues(issues, full);
  }

  return {
    v: 1,
    detail,
    generatedAt,
    status: rollupStatus(issues),
    issues,
    daemon: {
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      mode: input.opts.mode,
      workspaceCwd: input.boundWorkspace,
      ...(input.startup ? { startup: cloneStartup(input.startup) } : {}),
      ...(input.qwenCodeVersion
        ? { qwenCodeVersion: input.qwenCodeVersion }
        : {}),
      ...(input.daemonLog?.getDaemonId()
        ? { daemonId: input.daemonLog.getDaemonId() }
        : {}),
      ...(daemonLogStatus
        ? {
            runId: daemonLogStatus.runId,
            logMode: daemonLogStatus.mode,
            logHealth: daemonLogStatus.health,
          }
        : {}),
      ...(detail === 'full' && input.daemonLog?.getLogPath()
        ? { logPath: input.daemonLog.getLogPath() }
        : {}),
      ...(detail === 'full' && daemonLogStatus
        ? {
            logIssues: daemonLogStatus.issues,
            logDroppedRecords: daemonLogStatus.droppedRecords,
            logDroppedBytes: daemonLogStatus.droppedBytes,
          }
        : {}),
    },
    security: {
      tokenConfigured: Boolean(input.opts.token),
      requireAuth: input.opts.requireAuth === true,
      loopbackBind: isLoopbackBind(input.opts.hostname),
      allowOriginConfigured:
        input.opts.allowOrigins !== undefined &&
        input.opts.allowOrigins.length > 0,
      allowOriginMode: allowOriginMode(input.opts.allowOrigins),
      sessionShellCommandEnabled: input.sessionShellCommandEnabled,
      ...(input.oauthEnabled ? { oauthEnabled: true } : {}),
    },
    limits: {
      maxRegisteredWorkspaces:
        input.opts.maxRegisteredWorkspaces ?? MAX_REGISTERED_WORKSPACES,
      ...(input.maxChannelControlWorkspaces !== undefined
        ? { maxChannelControlWorkspaces: input.maxChannelControlWorkspaces }
        : {}),
      maxSessions: bridgeSnapshot.limits.maxSessions,
      maxTotalSessions: positiveFiniteOrNull(input.opts.maxTotalSessions),
      maxPendingPromptsPerSession:
        bridgeSnapshot.limits.maxPendingPromptsPerSession,
      listenerMaxConnections: listenerMaxConnections(input.opts.maxConnections),
      maxSseConnections: sseMaxConnections(
        input.opts.maxConnections,
        input.opts.maxSseConnections,
      ),
      maxSseConnectionsPerListener: sseListenerCapsForStatus(
        input.opts.maxConnections,
        input.opts.maxSseConnections,
      ),
      eventRingSize: bridgeSnapshot.limits.eventRingSize,
      eventRingMaxBytes: bridgeSnapshot.limits.eventRingMaxBytes,
      compactedReplayMaxBytes: bridgeSnapshot.limits.compactedReplayMaxBytes,
      maxJournalEvents: bridgeSnapshot.limits.maxJournalEvents,
      maxJournalBytes: bridgeSnapshot.limits.maxJournalBytes,
      promptDeadlineMs: positiveFiniteOrNull(input.opts.promptDeadlineMs),
      // Effective budget, not the raw flag: the reaper is default-on, so
      // `null` here means "disabled" (direct embeds passing 0), never
      // "no writer eviction" — an unset flag reports the 60s default.
      writerIdleTimeoutMs: positiveFiniteOrNull(
        resolveWriterIdleBudgetMs(input.opts.writerIdleTimeoutMs),
      ),
      channelIdleTimeoutMs: bridgeSnapshot.limits.channelIdleTimeoutMs,
      sessionIdleTimeoutMs: bridgeSnapshot.limits.sessionIdleTimeoutMs,
      sessionPromptSettledCloseGraceMs:
        bridgeSnapshot.limits.sessionPromptSettledCloseGraceMs,
      ...(bridgeSnapshot.limits.maxSessionsPerChild !== undefined
        ? { maxSessionsPerChild: bridgeSnapshot.limits.maxSessionsPerChild }
        : {}),
      acpConnectionCap: acpSnapshot?.connectionCap ?? null,
      acpPreAttachMaxFramesPerStream:
        acpSnapshot !== undefined ? ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM : null,
      acpPreAttachMaxFramesPerConnection:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION
          : null,
      acpPreAttachMaxFramesGlobal:
        acpSnapshot !== undefined ? ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL : null,
      acpPreAttachMaxPayloadBytesPerConnection:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION
          : null,
      acpPreAttachMaxPayloadBytesGlobal:
        acpSnapshot !== undefined
          ? ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL
          : null,
      memory: toDaemonStatusMemoryLimits(
        memoryBudget,
        input.getChildHeapPolicySnapshot?.(),
        bridgeSnapshot.limits.journalGrowth
          ? {
              ...bridgeSnapshot.limits.journalGrowth,
              baselineMaxEvents: bridgeSnapshot.limits.maxJournalEvents,
              baselineMaxBytes: bridgeSnapshot.limits.maxJournalBytes,
            }
          : null,
        input.childAdmissionEnforced,
      ),
    },
    ...(workspaceRuntimes && workspaceRuntimes.length > 1
      ? {
          workspaces: workspaceRuntimes.map((runtime) => ({
            id: runtime.workspaceId,
            cwd: runtime.workspaceCwd,
            ...(runtime.displayName !== undefined
              ? { displayName: runtime.displayName }
              : {}),
            primary: runtime.primary,
            trusted: runtime.trusted,
          })),
        }
      : {}),
    capabilities: {
      protocolVersions: input.protocolVersions,
      features: [...input.features],
    },
    runtime: {
      sessions: {
        active: aggregatedSessionCount,
        ...(totalAdmissionSnapshot
          ? { admissionInFlight: totalAdmissionSnapshot.inFlight }
          : {}),
      },
      permissions: {
        pending: aggregatedPendingPermissionCount,
        policy: bridgeSnapshot.permissionPolicy,
      },
      channel: {
        live: aggregatedChannelLive,
        ...(aggregatedQuarantinedChannels.length > 0
          ? {
              quarantinedCount: aggregatedQuarantinedChannels.length,
              quarantined: aggregatedQuarantinedChannels,
            }
          : {}),
      },
      channelWorker,
      ...(channelWorkers && channelWorkers.length > 0
        ? { channelWorkers }
        : {}),
      transport: {
        restSseActive: input.getRestSseActive(),
        streamOccupancy: input.getStreamOccupancy(),
        acp: {
          enabled: acpSnapshot !== undefined,
          connections: acpAggregate?.connectionCount ?? 0,
          connectionStreams: acpAggregate?.connectionStreams ?? 0,
          sessionStreams: acpAggregate?.sessionStreams ?? 0,
          sseStreams: acpAggregate?.sseStreams ?? 0,
          wsStreams: acpAggregate?.wsStreams ?? 0,
          pendingClientRequests: acpAggregate?.pendingClientRequests ?? 0,
          preAttach: {
            bufferedConnectionFrames:
              acpAggregate?.bufferedConnectionFrames ?? 0,
            bufferedSessionFrames: acpAggregate?.bufferedSessionFrames ?? 0,
            pendingDeliveryFrames: acpAggregate?.pendingDeliveryFrames ?? 0,
            usedFrames: acpAggregate?.preAttach.usedFrames ?? 0,
            usedBytes: acpAggregate?.preAttach.usedBytes ?? 0,
            highWaterFrames: acpAggregate?.preAttach.highWaterFrames ?? 0,
            highWaterBytes: acpAggregate?.preAttach.highWaterBytes ?? 0,
            guardFailures: acpAggregate?.preAttach.guardFailures ?? 0,
          },
        },
      },
      rateLimit: {
        enabled: input.opts.rateLimit === true,
        rejectedSinceStart: rateLimitHits,
      },
      ...(input.getPerfSnapshot ? { perf: input.getPerfSnapshot() } : {}),
      ...(() => {
        if (input.includeMetrics === false) return {};
        const slowRoutes = input.getSlowRoutes?.();
        const turnTiming = input.getTurnTiming?.();
        if (
          !input.getMetricsSeries &&
          slowRoutes === undefined &&
          turnTiming === undefined
        ) {
          return {};
        }
        const rawSeries = input.getMetricsSeries
          ? input.getMetricsSeries()
          : [];
        const series =
          input.metricsSince !== undefined
            ? rawSeries.filter((bucket) => bucket.t > input.metricsSince!)
            : detail === 'full'
              ? rawSeries
              : rawSeries.slice(-1);
        return {
          metrics: {
            series,
            ...(slowRoutes !== undefined ? { slowRoutes } : {}),
            ...(turnTiming !== undefined ? { turnTiming } : {}),
          },
        };
      })(),
      activity,
      ...(runtimeMemory ? { memory: runtimeMemory } : {}),
      ...(runtimeCleanup ? { cleanup: runtimeCleanup } : {}),
      ...(loadAdmissionSnapshot
        ? { loadAdmission: loadAdmissionSnapshot }
        : {}),
      ...(hostMemorySnapshot ? { hostMemory: hostMemorySnapshot } : {}),
      ...(diskSpaceSnapshot ? { diskSpace: diskSpaceSnapshot } : {}),
      ...(hostResourceLimitsSnapshot
        ? { hostResources: hostResourceLimitsSnapshot }
        : {}),
      ...(nativeScannerStatus
        ? { nativeScanner: nativeScannerStatus.nativeScanner }
        : {}),
      process: process.memoryUsage(),
    },
    ...(full ? { full } : {}),
  };
}

function cloneStartup(startup: DaemonStartupSnapshot): DaemonStartupSnapshot {
  return {
    processStartedAt: startup.processStartedAt,
    ...(startup.listenerReadyAt
      ? { listenerReadyAt: startup.listenerReadyAt }
      : {}),
    ...(startup.processToListenMs !== undefined
      ? { processToListenMs: startup.processToListenMs }
      : {}),
    ...(startup.runQwenServeToListenMs !== undefined
      ? { runQwenServeToListenMs: startup.runQwenServeToListenMs }
      : {}),
    preheat: {
      status: startup.preheat.status,
      ...(startup.preheat.durationMs !== undefined
        ? { durationMs: startup.preheat.durationMs }
        : {}),
      ...(startup.preheat.error ? { error: startup.preheat.error } : {}),
    },
  };
}

async function buildFullStatus(
  input: BuildDaemonStatusOptions,
  acpSnapshot: AcpHttpSnapshot | undefined,
  sessions: BridgeDaemonStatusSnapshot['sessions'],
): Promise<FullDaemonStatus> {
  const targetRuntime = input.workspaceTarget;
  const targetWorkspaceCwd =
    targetRuntime?.workspaceCwd ?? input.boundWorkspace;
  const ctx: WorkspaceRequestContext = {
    route: 'GET /daemon/status',
    workspaceCwd: targetWorkspaceCwd,
  };
  const workspaceService = targetRuntime?.workspaceService ?? input.workspace;
  const toolsBridge = targetRuntime?.bridge ?? input.bridge;
  const primaryEntry = input.workspaceRegistry?.primaryEntry;
  const primaryEnv =
    primaryEntry?.state === 'active'
      ? primaryEntry.current?.runtime.env
      : undefined;
  const envMetadata = targetRuntime ? targetRuntime.env : primaryEnv;
  const hooksEnvironment =
    envMetadata === undefined
      ? undefined
      : envMetadata.mode === 'runtime-overlay'
        ? (envMetadata.effectiveEnv ?? {})
        : envMetadata.effectiveEnv;
  const [mcp, skills, tools, providers, env, preflight, hooks, extensions] =
    await Promise.all([
      collectSection('workspace.mcp', () =>
        fallbackOnAcpMethodNotFound(
          () => workspaceService.getWorkspaceMcpStatus(ctx),
          () => createIdleWorkspaceMcpStatus(ctx.workspaceCwd),
        ),
      ),
      collectSection('workspace.skills', () =>
        workspaceService.getWorkspaceSkillsStatus(ctx),
      ),
      collectSection('workspace.tools', () =>
        fallbackOnAcpMethodNotFound(
          () => toolsBridge.getWorkspaceToolsStatus(),
          () => createIdleWorkspaceToolsStatus(ctx.workspaceCwd),
        ),
      ),
      collectSection('workspace.providers', () =>
        workspaceService.getWorkspaceProvidersStatus(ctx),
      ),
      collectSection('workspace.env', () =>
        workspaceService.getWorkspaceEnvStatus(ctx),
      ),
      collectSection('workspace.preflight', () =>
        workspaceService.getWorkspacePreflightStatus(ctx),
      ),
      collectSection('workspace.hooks', () =>
        hooksEnvironment !== undefined
          ? workspaceService.getWorkspaceHooksStatus(ctx, {
              environment: hooksEnvironment,
            })
          : workspaceService.getWorkspaceHooksStatus(ctx),
      ),
      collectSection('workspace.extensions', () =>
        workspaceService.getWorkspaceExtensionsStatus(ctx),
      ),
    ]);

  const managedRuntimes = input.workspaceRegistry?.listManaged?.();
  const acpMounts = (acpSnapshot?.mounts ?? []).map((mount) => {
    if (!managedRuntimes) return mount;
    const runtime = mount.primary
      ? managedRuntimes.find((r) => r.primary)
      : managedRuntimes.find((r) => r.workspaceId === mount.workspaceId);
    if (!runtime) return mount;
    const activeAcpChildren =
      runtime.bridge.liveChannelCount ??
      (runtime.bridge.isChannelLive() ? 1 : 0);
    return { ...mount, activeAcpChildren };
  });

  return {
    sessions,
    acpMounts,
    acpConnections: acpSnapshot?.connections ?? [],
    workspace: {
      mcp,
      skills,
      tools,
      providers,
      env,
      preflight,
      hooks,
      extensions,
    },
    ...(targetRuntime
      ? {
          workspaceTarget: {
            id: targetRuntime.workspaceId,
            cwd: targetRuntime.workspaceCwd,
            ...(targetRuntime.displayName !== undefined
              ? { displayName: targetRuntime.displayName }
              : {}),
            primary: targetRuntime.primary,
          },
        }
      : {}),
    auth: {
      supportedDeviceFlowProviders: [...input.supportedDeviceFlowProviders],
      pendingDeviceFlowCount: input.deviceFlowRegistry.listPending().length,
    },
  };
}

async function collectSection<T>(
  name: string,
  read: () => Promise<T>,
): Promise<DaemonStatusSection<T>> {
  const startMs = Date.now();
  try {
    const data = await withTimeout(read(), name, SECTION_TIMEOUT_MS);
    return {
      status: inferSectionStatus(data),
      durationMs: Date.now() - startMs,
      summary: summarizeStatusData(data),
      data,
    };
  } catch (err) {
    return {
      status: 'unavailable',
      durationMs: Date.now() - startMs,
      error: {
        kind: err instanceof SectionTimeoutError ? 'timeout' : 'error',
        message: errorMessage(err),
      },
    };
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  section: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SectionTimeoutError(section, timeoutMs)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface QuarantinedChannelEntry {
  workspaceIndex: number;
  workspaceCwd: string;
  internal: boolean;
  channel: BridgeChannelQuarantineSnapshot;
}

function pushRuntimeIssues(
  issues: DaemonStatusIssue[],
  acpSnapshot: ReturnType<AcpHttpHandle['registry']['getSnapshot']> | undefined,
  acpAggregate: AcpHttpSnapshot | undefined,
  rateLimitHits: Record<RateLimitTier, number>,
  input: BuildDaemonStatusOptions,
  channelWorker: ChannelWorkerSnapshot,
  channelWorkers: readonly ChannelWorkerGroupSnapshot[] | undefined,
  totalAdmissionSnapshot: TotalSessionAdmissionSnapshot | undefined,
  workspaceSnapshots: readonly WorkspaceBridgeStatusSnapshot[],
  quarantinedEntries: readonly QuarantinedChannelEntry[],
): void {
  for (const { workspaceCwd, internal, snapshot } of workspaceSnapshots) {
    if (
      snapshot.limits.maxSessions !== null &&
      snapshot.limits.maxSessions > 0 &&
      snapshot.sessionCount / snapshot.limits.maxSessions >=
        CAPACITY_WARNING_RATIO
    ) {
      issues.push({
        code: 'session_capacity_high',
        severity: 'warning',
        message:
          workspaceSnapshots.length > 1
            ? internal
              ? `An internal runtime's active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`
              : `Workspace ${workspaceCwd} active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`
            : `Active sessions are at ${snapshot.sessionCount}/${snapshot.limits.maxSessions}.`,
      });
    }
  }

  const maxTotalSessions = positiveFiniteOrNull(input.opts.maxTotalSessions);
  if (maxTotalSessions !== null) {
    const fallbackLiveCount = workspaceSnapshots.reduce(
      (sum, item) => sum + item.snapshot.sessionCount,
      0,
    );
    const totalActive =
      (totalAdmissionSnapshot?.liveCount ?? fallbackLiveCount) +
      (totalAdmissionSnapshot?.inFlight ?? 0);
    if (totalActive / maxTotalSessions >= CAPACITY_WARNING_RATIO) {
      issues.push({
        code: 'total_session_capacity_high',
        severity: 'warning',
        message: `Total active and in-flight sessions are at ${totalActive}/${maxTotalSessions}.`,
      });
    }
  }

  if (
    acpSnapshot !== undefined &&
    acpSnapshot.connectionCap !== null &&
    acpSnapshot.connectionCap > 0
  ) {
    // Per-mount cap is uniform (opts.maxConnections); warn on the busiest mount
    // so a saturated secondary workspace is visible, not just the primary's.
    const cap = acpSnapshot.connectionCap;
    const busiest = (acpAggregate?.mounts ?? []).reduce(
      (max, m) => Math.max(max, m.connectionCount),
      acpSnapshot.connectionCount,
    );
    if (busiest / cap >= CAPACITY_WARNING_RATIO) {
      issues.push({
        code: 'connection_capacity_high',
        severity: 'warning',
        message: `ACP connections are at ${busiest}/${cap} on the busiest workspace mount.`,
      });
    }
  }

  const pendingPermissionCount = workspaceSnapshots.reduce(
    (sum, item) => sum + item.snapshot.pendingPermissionCount,
    0,
  );
  if (pendingPermissionCount > 0) {
    issues.push({
      code: 'pending_permissions',
      severity: 'warning',
      message: `${pendingPermissionCount} permission request(s) are pending.`,
    });
  }

  const downWorkspaces = workspaceSnapshots.filter(
    (item) =>
      item.snapshot.sessionCount - (item.snapshot.privateSessionCount ?? 0) >
        0 && !item.snapshot.channelLive,
  );
  if (downWorkspaces.length > 0) {
    issues.push({
      code: 'acp_channel_down',
      severity: 'error',
      message:
        downWorkspaces.length === 1
          ? downWorkspaces[0]!.internal
            ? 'Active sessions exist but the ACP channel is not live for an internal runtime.'
            : `Active sessions exist but the ACP channel is not live for ${downWorkspaces[0]!.workspaceCwd}.`
          : `Active sessions exist but the ACP channel is not live for ${downWorkspaces.length} workspace(s).`,
    });
  }

  if (quarantinedEntries.length > 0) {
    const anyExitUnverified = quarantinedEntries.some(
      (entry) => entry.channel.exitUnverified,
    );
    const reasons = [
      ...new Set(quarantinedEntries.map((entry) => entry.channel.reason)),
    ];
    const single =
      quarantinedEntries.length === 1 ? quarantinedEntries[0] : undefined;
    const workspaceCount = new Set(
      quarantinedEntries.map((entry) => entry.workspaceIndex),
    ).size;
    issues.push({
      code: 'acp_channel_quarantined',
      severity: anyExitUnverified ? 'error' : 'warning',
      message: single
        ? single.channel.exitUnverified
          ? `ACP channel for ${single.internal ? 'an internal runtime' : single.workspaceCwd} failed exit verification after quarantine termination (${single.channel.reason}); operator action is required.`
          : `ACP channel for ${single.internal ? 'an internal runtime' : single.workspaceCwd} is quarantined (${single.channel.reason}); new sessions are refused until it settles or drains.`
        : anyExitUnverified
          ? `${quarantinedEntries.length} ACP channel(s) across ${workspaceCount} workspace(s) are quarantined (${reasons.join(', ')}) with unverified process exit; operator action is required.`
          : `${quarantinedEntries.length} ACP channel(s) across ${workspaceCount} workspace(s) are quarantined (${reasons.join(', ')}); new sessions are refused until they settle or drain.`,
    });
  }

  if (input.opts.rateLimit === true && sumRateHits(rateLimitHits) > 0) {
    issues.push({
      code: 'rate_limit_hits',
      severity: 'warning',
      message: `${sumRateHits(rateLimitHits)} request(s) have been rejected by rate limiting since start.`,
    });
  }

  for (const oauthIssue of input.getOAuthSecurityIssues?.() ?? []) {
    issues.push(oauthIssue);
  }

  const groupedWorkers =
    channelWorkers && channelWorkers.length > 0 ? channelWorkers : undefined;
  const workers = groupedWorkers ?? [channelWorker];
  for (const worker of workers) {
    pushChannelWorkerIssues(issues, worker, groupedWorkers !== undefined);
  }
  pushChannelRestoreIssues(issues, input.getChannelRestoreFailures?.() ?? []);
}

// A channel that failed to restore has no worker, so nothing above sees it.
// One issue per workspace, naming each channel with its own error; the same
// error is the channel's `runtime.lastError` in the workspace channel list.
// Exported because the bootstrap status route builds its own response, and
// boot records are written before the runtime app that serves the other one.
export function pushChannelRestoreIssues(
  issues: DaemonStatusIssue[],
  failures: readonly ChannelRestoreFailure[],
): void {
  const byWorkspace = new Map<string, ChannelRestoreFailure[]>();
  for (const failure of failures) {
    const list = byWorkspace.get(failure.workspaceCwd) ?? [];
    list.push(failure);
    byWorkspace.set(failure.workspaceCwd, list);
  }
  for (const [workspaceCwd, list] of byWorkspace) {
    // Bounded the way the sibling surface bounds the same class of data: a
    // `serve.channels` list is not length-limited, and this message is
    // returned on every status poll.
    const shown = list.slice(0, MAX_CHANNEL_STARTUP_FAILURES);
    const omitted = list.length - shown.length;
    issues.push({
      code: 'channel_restore_failed',
      severity: 'warning',
      message:
        `serve.channels for workspace ${workspaceCwd} were not restored: ` +
        `${shown
          .map(
            (failure) =>
              `${failure.channel.slice(
                0,
                MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
              )} (${failure.message})`,
          )
          .join('; ')}` +
        `${omitted > 0 ? `; and ${omitted} more` : ''}.`,
    });
  }
}

function pushChannelWorkerIssues(
  issues: DaemonStatusIssue[],
  channelWorker: ChannelWorkerSnapshot | ChannelWorkerGroupSnapshot,
  grouped: boolean,
): void {
  const workspace =
    'workspaceCwd' in channelWorker
      ? ` for workspace ${channelWorker.workspaceCwd}`
      : '';
  const section = grouped ? 'runtime.channelWorkers' : 'runtime.channelWorker';

  if (
    channelWorker.enabled &&
    (channelWorker.state === 'exited' || channelWorker.state === 'failed')
  ) {
    const detailParts = [
      channelWorker.pid !== undefined ? `pid=${channelWorker.pid}` : undefined,
      channelWorker.exitCode !== undefined
        ? `code=${channelWorker.exitCode ?? 'null'}`
        : undefined,
      channelWorker.signal ? `signal=${channelWorker.signal}` : undefined,
      channelWorker.restartCount !== undefined
        ? `restarts=${channelWorker.restartCount}`
        : undefined,
      channelWorker.lastExitAt
        ? `lastExitAt=${channelWorker.lastExitAt}`
        : undefined,
      channelWorker.lastRestartAt
        ? `lastRestartAt=${channelWorker.lastRestartAt}`
        : undefined,
      channelWorker.nextRestartAt
        ? `nextRestartAt=${channelWorker.nextRestartAt}`
        : undefined,
      channelWorker.lastHeartbeatAt
        ? `lastHeartbeatAt=${channelWorker.lastHeartbeatAt}`
        : undefined,
      channelWorker.staleHeartbeatAt
        ? `staleHeartbeatAt=${channelWorker.staleHeartbeatAt}`
        : undefined,
    ].filter(Boolean);
    const details =
      detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';
    const error = channelWorker.error ? `: ${channelWorker.error}` : '';
    const isPermanentFailure =
      channelWorker.state === 'failed' && !channelWorker.nextRestartAt;
    issues.push({
      code: 'channel_worker_exited',
      severity: isPermanentFailure ? 'error' : 'warning',
      message: `Channel worker${workspace} is ${channelWorker.state}${details}${error}.`,
      section,
    });
  }

  if (
    channelWorker.enabled &&
    channelWorker.state === 'running' &&
    channelWorker.requestedChannels !== undefined
  ) {
    const connected = new Set(channelWorker.channels);
    const failed = channelWorker.requestedChannels.filter(
      (channel) => !connected.has(channel),
    );
    if (failed.length > 0) {
      issues.push({
        code: 'channel_worker_partial_connect',
        severity: 'warning',
        message:
          `Channel worker${workspace} connected ${channelWorker.channels.length}/${channelWorker.requestedChannels.length} channel(s). ` +
          `Failed: ${failed.join(', ')}.`,
        section,
      });
    }
  }
}

function pushFullIssues(
  issues: DaemonStatusIssue[],
  full: FullDaemonStatus,
): void {
  for (const [name, section] of Object.entries(full.workspace)) {
    if (section.status === 'unavailable') {
      issues.push({
        code: 'workspace_status_unavailable',
        severity: 'warning',
        section: name,
        message: `${name} status is unavailable.`,
      });
    }
  }

  const preflight = full.workspace['preflight'];
  if (preflight && sectionHasStatus(preflight, 'error')) {
    issues.push({
      code: 'preflight_error',
      severity: 'error',
      section: 'preflight',
      message: 'Workspace preflight reports an error.',
    });
  }

  const mcp = full.workspace['mcp'];
  const mcpBudget = mcp ? inspectMcpBudget(mcp) : undefined;
  if (mcpBudget === 'exhausted') {
    issues.push({
      code: 'mcp_budget_exhausted',
      severity: 'error',
      section: 'mcp',
      message: 'MCP client budget is exhausted.',
    });
  } else if (mcpBudget === 'warning') {
    issues.push({
      code: 'mcp_budget_warning',
      severity: 'warning',
      section: 'mcp',
      message: 'MCP client budget is near capacity.',
    });
  }
}

function inferSectionStatus(data: unknown): DaemonStatusLevel {
  const statuses = collectStatuses(data);
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('warning')) return 'warning';
  return 'ok';
}

function summarizeStatusData(data: unknown): SectionSummary {
  const summary: SectionSummary = {};
  if (!isRecord(data)) return summary;

  copyBoolean(data, summary, 'initialized');
  copyBoolean(data, summary, 'acpChannelLive');
  copyString(data, summary, 'discoveryState');
  copyString(data, summary, 'budgetMode');
  copyNumber(data, summary, 'clientCount');
  copyNumber(data, summary, 'clientBudget');

  for (const key of [
    'cells',
    'errors',
    'servers',
    'budgets',
    'skills',
    'tools',
    'providers',
    'hooks',
    'extensions',
  ]) {
    const value = data[key];
    if (Array.isArray(value)) {
      summary[`${key}Count`] = value.length;
    }
  }

  summarizeMcpServers(data, summary);

  return summary;
}

function summarizeMcpServers(
  data: StatusRecord,
  summary: SectionSummary,
): void {
  const servers = data['servers'];
  if (!Array.isArray(servers)) return;
  let connected = 0;
  let errored = 0;
  let disabled = 0;
  for (const server of servers) {
    if (!isRecord(server)) continue;
    if (server['disabled'] === true) {
      disabled++;
    } else if (server['status'] === 'error') {
      errored++;
    } else if (server['mcpStatus'] === 'connected') {
      connected++;
    }
  }
  summary['serversConnected'] = connected;
  summary['serversErrored'] = errored;
  summary['serversDisabled'] = disabled;
}

function collectStatuses(data: unknown): string[] {
  const statuses: string[] = [];
  visitStatusContainers(data, (record) => {
    const status = record['status'];
    if (typeof status === 'string') statuses.push(status);
  });
  return statuses;
}

function sectionHasStatus(
  section: WorkspaceStatusSection,
  status: string,
): boolean {
  return collectStatuses(section.data).includes(status);
}

function inspectMcpBudget(
  section: WorkspaceStatusSection,
): 'warning' | 'exhausted' | undefined {
  const data = section.data;
  if (!isRecord(data)) return undefined;
  const budgetIssue = inspectBudgetContainers(data);
  if (budgetIssue) return budgetIssue;

  const clientCount = numberValue(data['clientCount']);
  const clientBudget = numberValue(data['clientBudget']);
  if (
    clientCount !== undefined &&
    clientBudget !== undefined &&
    clientBudget > 0
  ) {
    const ratio = clientCount / clientBudget;
    if (ratio >= 1) return 'exhausted';
    if (ratio >= 0.75) return 'warning';
  }
  return undefined;
}

function inspectBudgetContainers(
  data: unknown,
): 'warning' | 'exhausted' | undefined {
  let result: 'warning' | 'exhausted' | undefined;
  visitStatusContainers(data, (record) => {
    if (result === 'exhausted') return;
    const errorKind = record['errorKind'];
    const disabledReason = record['disabledReason'];
    const status = record['status'];
    const kind = record['kind'];
    const refusedCount = numberValue(record['refusedCount']);
    if (
      errorKind === 'budget_exhausted' ||
      disabledReason === 'budget' ||
      (kind === 'mcp_budget' && status === 'error') ||
      (refusedCount !== undefined && refusedCount > 0)
    ) {
      result = 'exhausted';
      return;
    }
    if (kind === 'mcp_budget' && status === 'warning') {
      result = 'warning';
    }
  });
  return result;
}

function visitStatusContainers(
  data: unknown,
  visit: (record: StatusRecord) => void,
): void {
  if (!isRecord(data)) return;
  visit(data);
  for (const key of [
    'cells',
    'errors',
    'servers',
    'budgets',
    'skills',
    'tools',
    'providers',
    'hooks',
    'extensions',
  ]) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) visitStatusContainers(item, visit);
  }
}

function rollupStatus(issues: readonly DaemonStatusIssue[]): DaemonStatusLevel {
  if (issues.some((issue) => issue.severity === 'error')) return 'error';
  if (issues.length > 0) return 'warning';
  return 'ok';
}

export function allowOriginMode(
  allowOrigins: readonly string[] | undefined,
): 'none' | 'specific' | 'any' {
  if (!allowOrigins || allowOrigins.length === 0) return 'none';
  return allowOrigins.includes('*') ? 'any' : 'specific';
}

export function listenerMaxConnections(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_LISTENER_MAX_CONNECTIONS;
  if (value === 0 || value === Infinity) return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Fraction of the listener cap reserved for long-lived REST SSE streams.
 * The remainder is headroom for short requests (`/health`, static assets,
 * JSON API calls) so SSE accumulation can never silently occupy every
 * listener slot and take the whole HTTP surface down at accept time.
 */
export const SSE_LISTENER_CAP_FRACTION = 0.8;

/**
 * Effective admission cap for concurrent REST SSE streams (`null` means
 * unlimited). Without an explicit `maxSseConnections`, the cap derives
 * from the effective listener cap (80%, at least one stream); a disabled
 * listener cap disables the derived SSE cap too. An explicit value is
 * honoured downward but normalised: fractional values floor to at least
 * one stream (so `0.8` cannot collapse into the enforcement site's
 * `> 0` "unlimited" gate while status publishes `0`), and the result is
 * clamped to the listener's headroom ceiling so an explicit cap above the
 * listener budget cannot silently erase the reserved short-request
 * headroom. `0` / `Infinity` keep meaning unlimited even when the
 * listener cap is disabled — an explicit cap still applies in that case.
 */
export function sseMaxConnections(
  listenerCap: number | undefined,
  sseCap: number | undefined,
): number | null {
  const listener = listenerMaxConnections(listenerCap);
  // At least one stream must be admittable even for tiny listener caps.
  const ceiling =
    listener === null
      ? null
      : Math.max(1, Math.floor(listener * SSE_LISTENER_CAP_FRACTION));
  if (sseCap !== undefined) {
    if (sseCap === 0 || sseCap === Infinity) return null;
    if (!Number.isFinite(sseCap) || sseCap < 0) return null;
    const floor = Math.max(1, Math.floor(sseCap));
    return ceiling === null ? floor : Math.min(ceiling, floor);
  }
  return ceiling;
}

/**
 * Socket budget of the pairing listeners (local-control and remote-access).
 * Shared by `local-control/service.ts` and `remote-access.ts` so the budget
 * and the per-listener SSE clamp derived from it cannot drift.
 */
export const PAIRING_LISTENER_MAX_CONNECTIONS = 64;

/**
 * Admission caps for long-lived stream surfaces (issue #17554). `undefined`
 * means unlimited. `aggregate` bounds the daemon-wide total across every
 * surface and listener; `byListener` additionally clamps each listener so
 * the pairing surfaces keep the same short-request headroom guarantee as
 * the primary listener.
 */
export interface SseAdmissionCaps {
  aggregate: number | undefined;
  byListener: Record<ListenerKind, number | undefined>;
}

/**
 * Resolve the effective admission caps. The aggregate reuses
 * {@link sseMaxConnections} unchanged (explicit override floors/clamps;
 * `0`/`Infinity` and a disabled listener cap derive unlimited). The primary
 * listener's clamp IS the aggregate — it is already clamped to the primary
 * listener's headroom ceiling. Each pairing listener clamps at 80% of its
 * own 64-socket budget while the aggregate is enabled; when the operator
 * disables the cap, the per-listener clamps are disabled too (parity with
 * the primary listener's opt-out semantics).
 */
export function resolveSseAdmissionCaps(opts: {
  maxConnections?: number;
  maxSseConnections?: number;
}): SseAdmissionCaps {
  const aggregate =
    sseMaxConnections(opts.maxConnections, opts.maxSseConnections) ?? undefined;
  const pairing =
    aggregate === undefined
      ? undefined
      : Math.max(
          1,
          Math.floor(
            PAIRING_LISTENER_MAX_CONNECTIONS * SSE_LISTENER_CAP_FRACTION,
          ),
        );
  return {
    aggregate,
    byListener: {
      primary: aggregate,
      'local-control': pairing,
      'remote-access': pairing,
    },
  };
}

/** Status-payload view of the per-listener clamps (`null` = unlimited). */
export function sseListenerCapsForStatus(
  listenerCap: number | undefined,
  sseCap: number | undefined,
): Record<ListenerKind, number | null> {
  const { byListener } = resolveSseAdmissionCaps({
    maxConnections: listenerCap,
    maxSseConnections: sseCap,
  });
  return {
    primary: byListener.primary ?? null,
    'local-control': byListener['local-control'] ?? null,
    'remote-access': byListener['remote-access'] ?? null,
  };
}

export function positiveFiniteOrNull(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Default writer-stall budget applied when `--writer-idle-timeout-ms` is
 * unset. The reaper only fires while a write is stuck waiting for `drain`
 * (the consumer stopped reading and the kernel send buffer is full), so
 * healthy idle streams — whose 15s heartbeats keep flushing — are never
 * evicted regardless of this value. 60s bounds how long a stalled writer
 * can pin a listener slot before it is force-evicted.
 */
export const DEFAULT_WRITER_IDLE_TIMEOUT_MS = 60_000;

/**
 * Resolve the effective writer-stall budget. Unset ⇒ default-on reaper;
 * an explicit positive value wins; non-positive (direct embeds only — the
 * CLI flag validates positive integers) disables the reaper. Lives here
 * (not in the route module) so status surfaces can report the effective
 * budget without importing route code.
 */
export function resolveWriterIdleBudgetMs(
  flagValue: number | undefined,
): number {
  if (flagValue === undefined) return DEFAULT_WRITER_IDLE_TIMEOUT_MS;
  return flagValue > 0 ? flagValue : 0;
}

function zeroRateHits(): Record<RateLimitTier, number> {
  return { prompt: 0, mutation: 0, read: 0 };
}

function sumRateHits(hits: Record<RateLimitTier, number>): number {
  return hits.prompt + hits.mutation + hits.read;
}

function isRecord(value: unknown): value is StatusRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function copyBoolean(
  from: StatusRecord,
  to: SectionSummary,
  key: string,
): void {
  const value = from[key];
  if (typeof value === 'boolean') to[key] = value;
}

function copyString(from: StatusRecord, to: SectionSummary, key: string): void {
  const value = from[key];
  if (typeof value === 'string') to[key] = value;
}

function copyNumber(from: StatusRecord, to: SectionSummary, key: string): void {
  const value = numberValue(from[key]);
  if (value !== undefined) to[key] = value;
}
