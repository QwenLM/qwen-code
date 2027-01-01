/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedAgentCommandOptions,
  ManagedAgentRequestOptions,
} from '../managed-agent-provider';

export type ManagedStatusLevel = 'ok' | 'warning' | 'error' | 'unavailable';
export type ManagedStatusTab =
  | 'overview'
  | 'usage'
  | 'performance'
  | 'diagnostics';
export type ManagedWorkspaceRole = 'READER' | 'OPERATOR' | 'OWNER';
export type ManagedLogicalRuntimeState =
  | 'READY'
  | 'PROVISIONING'
  | 'DRAINING'
  | 'RECOVERY_BLOCKED'
  | 'LOST'
  | 'IDLE';
export type ManagedStorageState =
  | 'REGISTERED'
  | 'FENCE_ONLY'
  | 'RETIRING'
  | 'RETIRED'
  | 'UNREGISTERED';
export type ManagedStatusUsageRange = 'today' | 'week' | 'month';
export type ManagedStatusPerformanceWindow = '1h' | '6h' | '24h';
export type ManagedStatusSessionFilter =
  | 'all'
  | 'approval'
  | 'recovery'
  | 'retry'
  | 'queued';

export interface ManagedQuotaMeter {
  used: number;
  limit: number | null;
  held?: number;
}

export interface ManagedStatusConnectivity {
  status: 'connected' | 'degraded' | 'unavailable';
  activeSseStreams?: number;
  activeAcpStreams?: number;
  activeClientFilesBindings: number;
  nearestClientFilesExpiryAt?: number | null;
}

export interface ManagedStatusQuotas {
  activeTurns: ManagedQuotaMeter;
  activeRuntimes: ManagedQuotaMeter;
  outputCaptureBytes: ManagedQuotaMeter;
  extensionPackageBytes?: ManagedQuotaMeter;
  activeWorktrees?: ManagedQuotaMeter;
  rateLimitRejections1h?: number;
  quotaRejections1h?: number;
}

export interface ManagedStatusWorkspace {
  workspaceId: string;
  displayName: string;
  role: ManagedWorkspaceRole;
  runtimeState: ManagedLogicalRuntimeState;
  storageState: ManagedStorageState;
  isolationLevel?: string;
  logicalNodeName?: string | null;
  activeSessions: number;
  runningTurns: number;
  queuedMessages: number;
  lastHealthAt?: number | null;
  recoverySessionId?: string | null;
  recoveryTurnId?: string | null;
  canRecheckRecovery?: boolean;
}

export interface ManagedStatusChannel {
  channelId: string;
  displayName: string;
  kind: string;
  workspaceId?: string;
  role?: ManagedWorkspaceRole;
  connected: boolean;
  state: 'connected' | 'degraded' | 'disconnected';
  pendingDeliveries: number;
  failedDeliveries: number;
  failedDeliveryIds?: readonly string[];
  canRetryDeliveries?: boolean;
}

export interface ManagedStatusSchedulesSummary {
  enabledCount: number;
  blockedCount: number;
  succeeded24h?: number;
  failed24h: number;
  missed24h?: number;
  gateFailures24h?: number;
}

export interface ManagedStatusPrWatchSummary {
  activeBindings?: number;
  degradedBindings?: number;
}

export interface ManagedStatusAttentionCounts {
  pendingApprovals: number;
  recoveryBlocked: number;
  failedDeliveries: number;
  quotaPressured: number;
  scheduleGateFailures: number;
  retryingTurns?: number;
}

export interface ManagedStatusSummary {
  overallLevel: ManagedStatusLevel;
  tenantId: string;
  actorId?: string;
  serverVersion: string;
  contractGeneration: number | string;
  capturedAt: number;
  connectivity: ManagedStatusConnectivity;
  quotas: ManagedStatusQuotas;
  workspaces: readonly ManagedStatusWorkspace[];
  channels: readonly ManagedStatusChannel[];
  channelsIncomplete?: boolean;
  schedulesSummary: ManagedStatusSchedulesSummary;
  prWatchSummary: ManagedStatusPrWatchSummary;
  attentionCounts: ManagedStatusAttentionCounts;
}

export interface ManagedStatusUsageTotals {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  requests: number;
  sessions: number;
}

export interface ManagedStatusCacheCoverage {
  knownRequests: number;
  totalRequests: number;
  knownPromptTokens: number;
  totalPromptTokens: number;
  cacheReadRate: number | null;
  cacheHitUnknown: boolean;
}

export interface ManagedStatusUsageBucket {
  key: string;
  label?: string;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  requests: number;
  share: number;
  cacheReadRate: number | null;
  cacheHitUnknown?: boolean;
}

export interface ManagedStatusHeatmapPoint {
  date: string;
  tokens: number;
  cacheReadRate?: number | null;
}

export interface ManagedStatusDailyPoint {
  date: string;
  tokens: number;
  sessions: number;
  requests?: number;
}

export interface ManagedStatusUsageResponse {
  range: ManagedStatusUsageRange;
  capturedAt: number;
  totals: ManagedStatusUsageTotals;
  cacheCoverage: ManagedStatusCacheCoverage;
  heatmap: readonly ManagedStatusHeatmapPoint[];
  heatmapDays?: number;
  byModel: readonly ManagedStatusUsageBucket[];
  byWorkspace: readonly ManagedStatusUsageBucket[];
  bySource: readonly ManagedStatusUsageBucket[];
  dailySeries: readonly ManagedStatusDailyPoint[];
}

export interface ManagedStatusPerformanceKpis {
  queueAndProvisionAvgMs: number | null;
  ttftAvgMs: number | null;
  effectiveOutputTokPerSec: number | null;
  retryRate: number | null;
}

export interface ManagedStatusLatencyPoint {
  timestamp: number;
  runtimeProvisionMs: number | null;
  claimWaitMs: number | null;
  ttftMs: number | null;
}

export interface ManagedStatusFailureBreakdown {
  rateLimited429: number;
  server5xx: number;
  timeout: number;
  transport: number;
  other?: number;
}

export interface ManagedStatusAsyncWorkloads {
  activeSideQueries: number;
  activeWorktrees: number;
  activeOutputCaptures: number;
}

export interface ManagedStatusPerformanceResponse {
  window: ManagedStatusPerformanceWindow;
  capturedAt: number;
  kpis: ManagedStatusPerformanceKpis;
  latencySeries: readonly ManagedStatusLatencyPoint[];
  failureBreakdown: ManagedStatusFailureBreakdown;
  asyncWorkloadCounts: ManagedStatusAsyncWorkloads;
  primaryAttributionCode: string;
}

export interface ManagedStatusSessionItem {
  sessionId: string;
  title: string;
  workspaceId: string;
  workspaceName?: string;
  role: ManagedWorkspaceRole;
  isOwnSession?: boolean;
  canMutate: boolean;
  phase: string;
  activeTurnId?: string | null;
  startedAt: number;
  queuedCount: number;
  queuePaused?: boolean;
  pendingApprovalCount: number;
  recoveryBlocked?: boolean;
  retryCount: number;
  subSessionCount: number;
  hasActiveTerminal: boolean;
}

export interface ManagedStatusSessionsResponse {
  items: readonly ManagedStatusSessionItem[];
  nextCursor?: string;
}

export interface ManagedStatusIncidentItem {
  incidentId?: string;
  kind: string;
  workspaceId: string;
  workspaceName?: string;
  sessionId?: string;
  errorCode: string;
  remediationKey: string;
  requestId?: string;
  traceparent?: string;
  occurredAt: number;
}

export interface ManagedStatusIncidentsResponse {
  items: readonly ManagedStatusIncidentItem[];
  nextCursor?: string;
}

export interface ManagedStatusChannelRetryResult {
  acceptedCount: number;
  skippedCount: number;
  replayed: boolean;
}

export interface ManagedStatusSummaryQuery {
  workspaceId?: string;
}

export interface ManagedStatusUsageQuery {
  range: ManagedStatusUsageRange;
  workspaceId?: string;
  utcOffsetMinutes?: number;
  heatmapDays?: number;
}

export interface ManagedStatusPerformanceQuery {
  window: ManagedStatusPerformanceWindow;
  workspaceId?: string;
}

export interface ManagedStatusSessionsQuery {
  workspaceId?: string;
  filter?: ManagedStatusSessionFilter;
  cursor?: string;
  limit?: number;
}

export interface ManagedStatusIncidentsQuery {
  workspaceId?: string;
  cursor?: string;
  limit?: number;
}

export interface ManagedStatusChannelRetryRequest {
  channelId: string;
  deliveryIds?: readonly string[];
}

export interface ManagedStatusProvider {
  getSummary(
    query: ManagedStatusSummaryQuery,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedStatusSummary>;
  queryUsage(
    query: ManagedStatusUsageQuery,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedStatusUsageResponse>;
  queryPerformance(
    query: ManagedStatusPerformanceQuery,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedStatusPerformanceResponse>;
  querySessions(
    query: ManagedStatusSessionsQuery,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedStatusSessionsResponse>;
  queryIncidents(
    query: ManagedStatusIncidentsQuery,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedStatusIncidentsResponse>;
  retryChannelDeliveries(
    request: ManagedStatusChannelRetryRequest,
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedStatusChannelRetryResult>;
}
