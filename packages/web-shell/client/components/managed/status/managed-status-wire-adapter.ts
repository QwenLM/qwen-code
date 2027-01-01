/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedLogicalRuntimeState,
  ManagedStatusAttentionCounts,
  ManagedStatusChannel,
  ManagedStatusChannelRetryResult,
  ManagedStatusConnectivity,
  ManagedStatusIncidentItem,
  ManagedStatusIncidentsResponse,
  ManagedStatusLevel,
  ManagedStatusPerformanceResponse,
  ManagedStatusPerformanceWindow,
  ManagedStatusQuotas,
  ManagedStatusSessionItem,
  ManagedStatusSessionsResponse,
  ManagedStatusSummary,
  ManagedStatusUsageBucket,
  ManagedStatusUsageRange,
  ManagedStatusUsageResponse,
  ManagedStatusWorkspace,
  ManagedStorageState,
  ManagedWorkspaceRole,
} from './managed-status-types';

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as RawRecord)
    : undefined;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeRole(value: unknown): ManagedWorkspaceRole {
  const upper = asString(value).toUpperCase();
  if (upper === 'OWNER' || upper === 'OPERATOR') return upper;
  return 'READER';
}

function normalizeRuntimeState(value: unknown): ManagedLogicalRuntimeState {
  const upper = asString(value).toUpperCase();
  switch (upper) {
    case 'READY':
    case 'PROVISIONING':
    case 'DRAINING':
    case 'RECOVERY_BLOCKED':
    case 'LOST':
    case 'IDLE':
      return upper;
    case 'ACTIVE':
      return 'READY';
    case 'DEGRADED':
      return 'RECOVERY_BLOCKED';
    case 'FAILED':
      return 'LOST';
    case 'STARTING':
      return 'PROVISIONING';
    default:
      return 'IDLE';
  }
}

function normalizeStorageState(value: unknown): ManagedStorageState {
  const upper = asString(value).toUpperCase();
  if (
    upper === 'REGISTERED' ||
    upper === 'FENCE_ONLY' ||
    upper === 'RETIRING' ||
    upper === 'RETIRED' ||
    upper === 'UNREGISTERED'
  ) {
    return upper;
  }
  return 'UNREGISTERED';
}

function normalizeChannelState(
  value: unknown,
): 'connected' | 'degraded' | 'disconnected' {
  const lower = asString(value).toLowerCase();
  if (lower === 'connected' || lower === 'active' || lower === 'ready') {
    return 'connected';
  }
  if (lower === 'degraded' || lower === 'retrying' || lower === 'warning') {
    return 'degraded';
  }
  return 'disconnected';
}

export function adaptManagedStatusSummary(raw: unknown): ManagedStatusSummary {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid status summary payload');
  }
  // Already in normalized Web Shell shape.
  if (
    typeof obj['overallLevel'] === 'string' &&
    asRecord(obj['connectivity']) &&
    asRecord(obj['quotas'])
  ) {
    return raw as ManagedStatusSummary;
  }

  const cp = asRecord(obj['controlPlane']);
  const quota = asRecord(obj['quota']);
  const attention = asRecord(obj['attention']);
  const workspacesRaw = asArray(obj['workspaces']);
  const channelsRaw = asArray(obj['channels']);
  const automationsRaw = asArray(obj['automations']);
  const clientFilesRaw = asArray(obj['clientFiles']);

  const workspaceRoleById = new Map<string, ManagedWorkspaceRole>();
  const workspaces: ManagedStatusWorkspace[] = workspacesRaw
    .map((entry): ManagedStatusWorkspace | null => {
      const w = asRecord(entry);
      if (!w) return null;
      const role = normalizeRole(w['role']);
      const workspaceId = asString(w['workspaceId']);
      if (workspaceId) workspaceRoleById.set(workspaceId, role);
      const runtimeState = normalizeRuntimeState(w['runtimeState']);
      return {
        workspaceId,
        displayName: asString(w['displayName'], workspaceId),
        role,
        runtimeState,
        storageState: normalizeStorageState(w['storageState']),
        isolationLevel: asOptionalString(w['storageKind']),
        activeSessions: asNumber(w['activeSessions']),
        runningTurns: asNumber(w['runningTurns']),
        queuedMessages: asNumber(w['queuedMessages']),
        lastHealthAt: asNullableNumber(w['lastHealthAt']),
        canRecheckRecovery: role === 'OWNER' || role === 'OPERATOR',
        recoverySessionId: asOptionalString(w['recoverySessionId']),
        recoveryTurnId: asOptionalString(w['recoveryTurnId']),
      };
    })
    .filter((item): item is ManagedStatusWorkspace => item !== null);

  const channels: ManagedStatusChannel[] = channelsRaw
    .map((entry): ManagedStatusChannel | null => {
      const c = asRecord(entry);
      if (!c) return null;
      const workspaceId = asOptionalString(c['workspaceId']);
      const role = workspaceId ? workspaceRoleById.get(workspaceId) : undefined;
      const state = normalizeChannelState(c['state']);
      const failedDeliveries = asNumber(c['failedDeliveries']);
      return {
        channelId: asString(c['channelId']),
        displayName: asString(c['displayName'], asString(c['channelId'])),
        kind: asString(c['platform'], asString(c['kind'], 'channel')),
        workspaceId,
        role,
        connected: state === 'connected',
        state,
        pendingDeliveries: asNumber(c['pendingDeliveries']),
        failedDeliveries,
        canRetryDeliveries:
          failedDeliveries > 0 && (role === 'OWNER' || role === 'OPERATOR'),
      };
    })
    .filter((item): item is ManagedStatusChannel => item !== null);

  let enabledCount = 0;
  let blockedCount = 0;
  let failed24h = 0;
  for (const entry of automationsRaw) {
    const a = asRecord(entry);
    if (!a) continue;
    if (asBoolean(a['enabled'])) enabledCount++;
    if (asBoolean(a['blocked'])) blockedCount++;
    failed24h += asNumber(a['recentFailures']);
  }

  let nearestExpiry: number | null = null;
  for (const entry of clientFilesRaw) {
    const b = asRecord(entry);
    const exp = asNullableNumber(b?.['expiresAt']);
    if (exp !== null && (nearestExpiry === null || exp < nearestExpiry)) {
      nearestExpiry = exp;
    }
  }

  const turnsDim = asRecord(quota?.['concurrentTurns']);
  const wsDim = asRecord(quota?.['workspaces']);
  const storageDim = asRecord(quota?.['storageBytes']);
  const sessionsDim = asRecord(quota?.['activeSessions']);

  let quotaPressured = 0;
  for (const dim of [turnsDim, wsDim, storageDim, sessionsDim]) {
    const st = asString(dim?.['state']).toLowerCase();
    if (st === 'near_limit' || st === 'exhausted') quotaPressured++;
  }

  const quotas: ManagedStatusQuotas = {
    activeTurns: {
      used: asNumber(turnsDim?.['used']),
      limit: asNullableNumber(turnsDim?.['limit']),
    },
    activeRuntimes: {
      used: workspaces.filter((w) => w.runtimeState !== 'IDLE').length,
      limit: asNullableNumber(wsDim?.['limit']),
    },
    outputCaptureBytes: {
      used: asNumber(storageDim?.['used']),
      limit: asNullableNumber(storageDim?.['limit']),
    },
  };

  const attentionCounts: ManagedStatusAttentionCounts = {
    pendingApprovals: asNumber(attention?.['pendingApprovals']),
    recoveryBlocked: asNumber(attention?.['recoveryBlocked']),
    failedDeliveries: asNumber(attention?.['failedDeliveries']),
    quotaPressured,
    scheduleGateFailures: asNumber(attention?.['failedSchedules']),
  };

  const cpStatus = asString(cp?.['status'], 'healthy').toLowerCase();
  const connectivity: ManagedStatusConnectivity = {
    status:
      cpStatus === 'healthy' || cpStatus === 'ok'
        ? 'connected'
        : cpStatus === 'unavailable'
          ? 'unavailable'
          : 'degraded',
    activeClientFilesBindings: clientFilesRaw.length,
    nearestClientFilesExpiryAt: nearestExpiry,
  };

  const hasError =
    attentionCounts.recoveryBlocked > 0 ||
    workspaces.some(
      (w) => w.runtimeState === 'RECOVERY_BLOCKED' || w.runtimeState === 'LOST',
    );
  const hasWarn =
    cpStatus !== 'healthy' ||
    attentionCounts.pendingApprovals > 0 ||
    attentionCounts.failedDeliveries > 0 ||
    attentionCounts.quotaPressured > 0 ||
    attentionCounts.scheduleGateFailures > 0;
  const overallLevel: ManagedStatusLevel = hasError
    ? 'error'
    : hasWarn
      ? 'warning'
      : 'ok';

  return {
    overallLevel,
    tenantId: asString(obj['tenantId'], 'current'),
    actorId: asOptionalString(obj['actorId']),
    serverVersion: asString(cp?.['serverVersion'], 'unknown'),
    contractGeneration:
      typeof cp?.['contractGeneration'] === 'number' ||
      typeof cp?.['contractGeneration'] === 'string'
        ? (cp['contractGeneration'] as number | string)
        : 0,
    capturedAt: asNumber(obj['generatedAt'], Date.now()),
    connectivity,
    quotas,
    workspaces,
    channels,
    channelsIncomplete:
      !Array.isArray(obj['channels']) || channels.length !== channelsRaw.length,
    schedulesSummary: {
      enabledCount,
      blockedCount,
      failed24h,
      gateFailures24h: attentionCounts.scheduleGateFailures,
    },
    prWatchSummary: {},
    attentionCounts,
  };
}

function adaptUsageBucket(
  entry: unknown,
  keyField: string,
  labelField: string,
  totalAllTokens: number,
): ManagedStatusUsageBucket | null {
  const obj = asRecord(entry);
  if (!obj) return null;
  const key = asString(obj[keyField]);
  const totalTokens = asNumber(obj['totalTokens']);
  const explicitShare = asNullableNumber(obj['tokenShare']);
  const share =
    explicitShare !== null
      ? explicitShare
      : totalAllTokens > 0
        ? totalTokens / totalAllTokens
        : 0;
  const cacheHitUnknown = asBoolean(obj['cacheHitUnknown']);
  return {
    key,
    label: asString(obj[labelField], key),
    totalTokens,
    inputTokens: asNumber(obj['promptTokens']),
    outputTokens: asNumber(obj['outputTokens']),
    cachedTokens: asNumber(obj['cachedTokens']),
    requests: asNumber(obj['requestsTotal']),
    share,
    cacheReadRate: cacheHitUnknown
      ? null
      : asNullableNumber(obj['cacheHitRate']),
    cacheHitUnknown,
  };
}

export function adaptManagedStatusUsage(
  raw: unknown,
  requestedRange: ManagedStatusUsageRange,
  requestedHeatmapDays?: number,
): ManagedStatusUsageResponse {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid status usage payload');
  }
  if (asRecord(obj['cacheCoverage']) && Array.isArray(obj['byModel'])) {
    return raw as ManagedStatusUsageResponse;
  }

  const totals = asRecord(obj['totals']);
  const totalTokens = asNumber(totals?.['totalTokens']);
  const cacheHitUnknown = asBoolean(totals?.['cacheHitUnknown']);
  const dailySeriesRaw = asArray(obj['dailySeries']);

  const dailySeries = dailySeriesRaw
    .map((entry) => {
      const d = asRecord(entry);
      if (!d) return null;
      return {
        date: asString(d['date']),
        tokens: asNumber(d['totalTokens']),
        sessions: 0,
        requests: asNumber(d['requestsTotal']),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const heatmapSeriesRaw = Array.isArray(obj['heatmap'])
    ? asArray(obj['heatmap'])
    : dailySeriesRaw;
  const heatmap = heatmapSeriesRaw
    .map((entry) => {
      const d = asRecord(entry);
      if (!d) return null;
      const unknown = asBoolean(d['cacheHitUnknown']);
      return {
        date: asString(d['date']),
        tokens: asNumber(d['totalTokens']),
        cacheReadRate: unknown ? null : asNullableNumber(d['cacheHitRate']),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const byModel = asArray(obj['models'])
    .map((e) =>
      adaptUsageBucket(e, 'modelKey', 'modelDisplayName', totalTokens),
    )
    .filter((item): item is ManagedStatusUsageBucket => item !== null);
  const byWorkspace = asArray(obj['byWorkspace'])
    .map((e) => adaptUsageBucket(e, 'workspaceId', 'displayName', totalTokens))
    .filter((item): item is ManagedStatusUsageBucket => item !== null);
  const bySource = asArray(obj['bySource'])
    .map((e) => adaptUsageBucket(e, 'sourceKind', 'sourceKind', totalTokens))
    .filter((item): item is ManagedStatusUsageBucket => item !== null);

  return {
    range: requestedRange,
    capturedAt: asNumber(obj['toMs'], Date.now()),
    totals: {
      totalTokens,
      inputTokens: asNumber(totals?.['promptTokens']),
      outputTokens: asNumber(totals?.['outputTokens']),
      cachedTokens: asNumber(totals?.['cachedTokens']),
      requests: asNumber(totals?.['requestsTotal']),
      sessions: 0,
    },
    cacheCoverage: {
      knownRequests: asNumber(totals?.['cacheKnownRequests']),
      totalRequests: asNumber(totals?.['requestsTotal']),
      knownPromptTokens: asNumber(totals?.['cacheKnownPromptTokens']),
      totalPromptTokens: asNumber(totals?.['promptTokens']),
      cacheReadRate: cacheHitUnknown
        ? null
        : asNullableNumber(totals?.['cacheHitRate']),
      cacheHitUnknown,
    },
    heatmap,
    heatmapDays: requestedHeatmapDays ?? heatmap.length,
    byModel,
    byWorkspace,
    bySource,
    dailySeries,
  };
}

export function adaptManagedStatusPerformance(
  raw: unknown,
  requestedWindow: ManagedStatusPerformanceWindow,
): ManagedStatusPerformanceResponse {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid status performance payload');
  }
  if (asRecord(obj['kpis']) && Array.isArray(obj['latencySeries'])) {
    return raw as ManagedStatusPerformanceResponse;
  }

  const summary = asRecord(obj['summary']);
  const failures = asRecord(obj['failures']);
  const queue = asRecord(obj['queueAndProvision']);
  const workloads = asRecord(obj['asyncWorkloads']);
  const hourlyRaw = asArray(obj['hourlySeries']);

  const avgProv = asNullableNumber(queue?.['avgRuntimeProvisionMs']);
  const avgClaim = asNullableNumber(queue?.['avgClaimWaitMs']);
  const queueAndProvisionMs =
    avgProv !== null || avgClaim !== null
      ? (avgProv ?? 0) + (avgClaim ?? 0)
      : null;

  const latencySeries = hourlyRaw
    .map((entry) => {
      const h = asRecord(entry);
      if (!h) return null;
      return {
        timestamp: asNumber(h['bucketHourMs']),
        runtimeProvisionMs: asNullableNumber(h['avgRuntimeProvisionMs']),
        claimWaitMs: asNullableNumber(h['avgClaimWaitMs']),
        ttftMs: asNullableNumber(h['avgTtftMs']),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const rateLimited429 = asNumber(failures?.['rateLimit429']);
  const server5xx = asNumber(failures?.['provider5xx']);
  const timeout = asNumber(failures?.['timeout']);
  const other = asNumber(failures?.['other']);
  const avgTtft = asNullableNumber(summary?.['avgTtftMs']);

  let primaryAttributionCode = 'healthy';
  if (rateLimited429 > 0) {
    primaryAttributionCode = 'upstream_rate_limited';
  } else if (avgProv !== null && avgProv >= 2000) {
    primaryAttributionCode = 'runtime_cold_start';
  } else if (avgClaim !== null && avgClaim >= 1000) {
    primaryAttributionCode = 'queue_wait';
  } else if (avgTtft !== null && avgTtft >= 2500) {
    primaryAttributionCode = 'model_latency';
  }

  return {
    window: requestedWindow,
    capturedAt: asNumber(obj['toMs'], Date.now()),
    kpis: {
      queueAndProvisionAvgMs: queueAndProvisionMs,
      ttftAvgMs: avgTtft,
      effectiveOutputTokPerSec: asNullableNumber(
        summary?.['effectiveOutputTokensPerSec'],
      ),
      retryRate: asNullableNumber(summary?.['retryRate']),
    },
    latencySeries,
    failureBreakdown: {
      rateLimited429,
      server5xx,
      timeout,
      transport: 0,
      other,
    },
    asyncWorkloadCounts: {
      activeSideQueries: asNumber(workloads?.['activeSideQueries']),
      activeWorktrees: asNumber(workloads?.['activeWorktrees']),
      activeOutputCaptures: asNumber(workloads?.['activeOutputCaptures']),
    },
    primaryAttributionCode,
  };
}

export function adaptManagedStatusSessions(
  raw: unknown,
): ManagedStatusSessionsResponse {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid status sessions payload');
  }
  const itemsRaw = asArray(obj['items']);
  const items: ManagedStatusSessionItem[] = itemsRaw
    .map((entry): ManagedStatusSessionItem | null => {
      const s = asRecord(entry);
      if (!s) return null;
      if (
        typeof s['canMutate'] === 'boolean' &&
        typeof s['phase'] === 'string'
      ) {
        return s as unknown as ManagedStatusSessionItem;
      }
      const ownedByCaller = asBoolean(s['ownedByCaller']);
      const ownerOnly = asBoolean(s['ownerOnly']);
      const role = normalizeRole(s['role']);
      const activeTurnStatus = asOptionalString(s['activeTurnStatus']);
      const recoveryBlocked = asBoolean(s['recoveryBlocked']);
      const pendingApprovals = asNumber(s['pendingApprovals']);
      const phase = recoveryBlocked
        ? 'recovery_blocked'
        : pendingApprovals > 0
          ? 'waiting_approval'
          : activeTurnStatus
            ? activeTurnStatus.toLowerCase()
            : asString(s['status'], 'active').toLowerCase();
      return {
        sessionId: asString(s['sessionId']),
        title: asString(s['title'], asString(s['sessionId'])),
        workspaceId: asString(s['workspaceId']),
        workspaceName: asOptionalString(s['workspaceName']),
        role,
        isOwnSession: ownedByCaller,
        canMutate:
          (!ownerOnly || ownedByCaller) &&
          (role === 'OWNER' || role === 'OPERATOR'),
        phase,
        activeTurnId: asOptionalString(s['activeTurnId']) ?? null,
        startedAt: asNumber(s['lastActiveAt'], asNumber(s['updatedAt'])),
        queuedCount: asNumber(s['queuedMessages']),
        queuePaused: asBoolean(s['queuePaused']),
        pendingApprovalCount: pendingApprovals,
        recoveryBlocked,
        retryCount: asNumber(s['retryCount']),
        subSessionCount: 0,
        hasActiveTerminal: false,
      };
    })
    .filter((item): item is ManagedStatusSessionItem => item !== null);
  return {
    items,
    nextCursor: asOptionalString(obj['nextCursor']),
  };
}

export function adaptManagedStatusIncidents(
  raw: unknown,
): ManagedStatusIncidentsResponse {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid status incidents payload');
  }
  const itemsRaw = asArray(obj['items']);
  const items: ManagedStatusIncidentItem[] = itemsRaw
    .map((entry): ManagedStatusIncidentItem | null => {
      const i = asRecord(entry);
      if (!i) return null;
      if (typeof i['errorCode'] === 'string') {
        return i as unknown as ManagedStatusIncidentItem;
      }
      const summaryCode = asString(i['summaryCode'], 'unknown_incident');
      return {
        incidentId: asOptionalString(i['incidentId']),
        kind: asString(i['kind'], 'incident'),
        workspaceId: asString(i['workspaceId']),
        sessionId: asOptionalString(i['sessionId']),
        errorCode: summaryCode,
        remediationKey: summaryCode,
        requestId: asOptionalString(i['requestId']),
        traceparent: asOptionalString(i['traceparent']),
        occurredAt: asNumber(i['occurredAt']),
      };
    })
    .filter((item): item is ManagedStatusIncidentItem => item !== null);
  return {
    items,
    nextCursor: asOptionalString(obj['nextCursor']),
  };
}

export function adaptManagedStatusChannelRetry(
  raw: unknown,
): ManagedStatusChannelRetryResult {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('Invalid channel retry payload');
  }
  if (typeof obj['acceptedCount'] === 'number') {
    return {
      acceptedCount: obj['acceptedCount'],
      skippedCount: asNumber(obj['skippedCount']),
      replayed: asBoolean(obj['replayed']),
    };
  }
  return {
    acceptedCount: asOptionalString(obj['resentDeliveryId']) ? 1 : 0,
    skippedCount: 0,
    replayed: asBoolean(obj['replayed']),
  };
}
