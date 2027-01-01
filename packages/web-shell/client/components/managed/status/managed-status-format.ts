/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedQuotaMeter,
  ManagedStatusIncidentItem,
  ManagedStatusLevel,
  ManagedStatusPerformanceResponse,
  ManagedStatusSummary,
  ManagedStatusTab,
  ManagedStatusUsageResponse,
  ManagedWorkspaceRole,
} from './managed-status-types';
import {
  interpolateStatusMessage,
  type ManagedStatusMessages,
} from './managed-status-messages';

export interface DerivedStatusAlert {
  id: string;
  level: 'warning' | 'error';
  targetTab: ManagedStatusTab;
  message: string;
}

export function canOperateWorkspace(role: ManagedWorkspaceRole): boolean {
  return role === 'OPERATOR' || role === 'OWNER';
}

export function formatWorkspaceRole(
  role: ManagedWorkspaceRole | undefined,
  msg: ManagedStatusMessages,
): string {
  switch (role) {
    case 'OWNER':
      return msg.roleOwner;
    case 'OPERATOR':
      return msg.roleOperator;
    case 'READER':
      return msg.roleReader;
    default:
      return role ?? '';
  }
}

export function formatStatusBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatStatusDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  if (clamped < 60_000) return `${(clamped / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

export function formatStatusPercent(rate: number | null | undefined): string {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const pct = Math.max(0, Math.min(100, rate * 100));
  return `${pct.toFixed(pct === 0 || pct >= 100 ? 0 : 1)}%`;
}

export function formatStatusTime(
  ts: number | null | undefined,
  locale: string,
): string {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatQuotaMeter(
  meter: ManagedQuotaMeter,
  unlimitedLabel: string,
  formatValue: (v: number) => string = (v) => v.toLocaleString(),
): string {
  const used = formatValue(meter.used);
  if (meter.limit == null) {
    return `${used} / ${unlimitedLabel}`;
  }
  return `${used} / ${formatValue(meter.limit)}`;
}

export function isQuotaPressured(meter: ManagedQuotaMeter): boolean {
  return (
    meter.limit != null && meter.limit > 0 && meter.used / meter.limit >= 0.85
  );
}

export function deriveStatusAlerts(
  summary: ManagedStatusSummary | undefined,
  error: Error | null,
  msg: ManagedStatusMessages,
): DerivedStatusAlert[] {
  const alerts: DerivedStatusAlert[] = [];
  if (error || summary?.connectivity.status === 'unavailable') {
    alerts.push({
      id: 'control-plane-unavailable',
      level: 'error',
      targetTab: 'overview',
      message: msg.alertBannerUnavailable,
    });
  }
  if (!summary) return alerts;

  const { attentionCounts } = summary;
  const blockedWorkspaces = Math.max(
    attentionCounts.recoveryBlocked,
    summary.workspaces.filter(
      (ws) =>
        ws.runtimeState === 'RECOVERY_BLOCKED' || ws.runtimeState === 'LOST',
    ).length,
  );
  if (blockedWorkspaces > 0) {
    alerts.push({
      id: 'recovery-blocked',
      level: 'error',
      targetTab: 'overview',
      message: interpolateStatusMessage(msg.alertBannerRecovery, {
        count: blockedWorkspaces,
      }),
    });
  }
  if (attentionCounts.pendingApprovals > 0) {
    alerts.push({
      id: 'pending-approvals',
      level: 'warning',
      targetTab: 'diagnostics',
      message: interpolateStatusMessage(msg.alertBannerApprovals, {
        count: attentionCounts.pendingApprovals,
      }),
    });
  }
  const failedDeliveries = Math.max(
    attentionCounts.failedDeliveries,
    summary.channels.reduce((acc, ch) => acc + ch.failedDeliveries, 0),
  );
  if (failedDeliveries > 0) {
    alerts.push({
      id: 'failed-deliveries',
      level: 'warning',
      targetTab: 'overview',
      message: interpolateStatusMessage(msg.alertBannerDeliveries, {
        count: failedDeliveries,
      }),
    });
  }
  if (
    attentionCounts.quotaPressured > 0 ||
    (summary.quotas.rateLimitRejections1h ?? 0) > 0 ||
    isQuotaPressured(summary.quotas.activeTurns) ||
    isQuotaPressured(summary.quotas.activeRuntimes)
  ) {
    alerts.push({
      id: 'quota-pressure',
      level: 'warning',
      targetTab: 'overview',
      message: msg.alertBannerQuota,
    });
  }
  const gateFailures = Math.max(
    attentionCounts.scheduleGateFailures,
    summary.schedulesSummary.gateFailures24h ?? 0,
  );
  if (gateFailures > 0) {
    alerts.push({
      id: 'schedule-gates',
      level: 'warning',
      targetTab: 'overview',
      message: interpolateStatusMessage(msg.alertBannerSchedules, {
        count: gateFailures,
      }),
    });
  }
  if (
    alerts.length === 0 &&
    (summary.overallLevel === 'warning' || summary.overallLevel === 'error')
  ) {
    alerts.push({
      id: 'overall-degraded',
      level: summary.overallLevel === 'error' ? 'error' : 'warning',
      targetTab: 'overview',
      message: msg.alertBannerDegraded,
    });
  }
  return alerts;
}

export function resolveEffectiveStatusLevel(
  summary: ManagedStatusSummary | undefined,
  error: Error | null,
): ManagedStatusLevel {
  if (error && !summary) return 'unavailable';
  if (!summary) return 'unavailable';
  if (summary.connectivity.status === 'unavailable') return 'error';
  return summary.overallLevel;
}

export interface SanitizedSupportBundle {
  schema: 'qwen-managed-status-support-bundle/v1';
  capturedAt: string;
  tenantId: string;
  serverVersion: string;
  contractGeneration: number | string;
  workspaceScope: string;
  redaction: {
    strippedFields: readonly string[];
  };
  overallLevel: ManagedStatusLevel;
  connectivity: {
    status: ManagedStatusSummary['connectivity']['status'];
    activeSseStreams?: number;
    activeAcpStreams?: number;
    activeClientFilesBindings: number;
  };
  quotas: {
    activeTurns: ManagedQuotaMeter;
    activeRuntimes: ManagedQuotaMeter;
    outputCaptureBytes: ManagedQuotaMeter;
    extensionPackageBytes?: ManagedQuotaMeter;
    activeWorktrees?: ManagedQuotaMeter;
    rateLimitRejections1h?: number;
  };
  attentionCounts: ManagedStatusSummary['attentionCounts'];
  workspaces: ReadonlyArray<{
    workspaceId: string;
    displayName: string;
    role: ManagedWorkspaceRole;
    runtimeState: string;
    storageState: string;
    isolationLevel?: string;
    logicalNodeName?: string | null;
    activeSessions: number;
    runningTurns: number;
    queuedMessages: number;
    lastHealthAt?: number | null;
  }>;
  channels: ReadonlyArray<{
    channelId: string;
    kind: string;
    state: string;
    pendingDeliveries: number;
    failedDeliveries: number;
  }>;
  schedulesSummary: ManagedStatusSummary['schedulesSummary'];
  prWatchSummary: ManagedStatusSummary['prWatchSummary'];
  performance?: {
    window: string;
    primaryAttributionCode: string;
    kpis: ManagedStatusPerformanceResponse['kpis'];
    failureBreakdown: ManagedStatusPerformanceResponse['failureBreakdown'];
  };
  incidents: ReadonlyArray<{
    kind: string;
    workspaceId: string;
    errorCode: string;
    remediationKey: string;
    requestId?: string;
    traceparent?: string;
    occurredAt: number;
  }>;
}

const REDACTED_FIELD_NAMES = [
  'pid',
  'hostPath',
  'workspaceCwd',
  'podIp',
  'runtimeEndpoint',
  'bindingId',
  'bootId',
  'stackTrace',
  'promptContent',
  'credentials',
] as const;

/**
 * Constructs a strictly whitelisted, tenant-safe support bundle JSON object.
 * Never copies arbitrary extra properties from server payloads so physical
 * topology identifiers or raw stack traces cannot leak even if introduced.
 */
export function buildSanitizedSupportBundle({
  summary,
  workspaceId,
  performance,
  incidents,
}: {
  summary: ManagedStatusSummary;
  workspaceId?: string;
  performance?: ManagedStatusPerformanceResponse;
  incidents?: readonly ManagedStatusIncidentItem[];
}): SanitizedSupportBundle {
  return {
    schema: 'qwen-managed-status-support-bundle/v1',
    capturedAt: new Date(summary.capturedAt || Date.now()).toISOString(),
    tenantId: summary.tenantId,
    serverVersion: summary.serverVersion,
    contractGeneration: summary.contractGeneration,
    workspaceScope: workspaceId ?? 'all_authorized',
    redaction: {
      strippedFields: REDACTED_FIELD_NAMES,
    },
    overallLevel: summary.overallLevel,
    connectivity: {
      status: summary.connectivity.status,
      ...(summary.connectivity.activeSseStreams !== undefined
        ? { activeSseStreams: summary.connectivity.activeSseStreams }
        : {}),
      ...(summary.connectivity.activeAcpStreams !== undefined
        ? { activeAcpStreams: summary.connectivity.activeAcpStreams }
        : {}),
      activeClientFilesBindings: summary.connectivity.activeClientFilesBindings,
    },
    quotas: {
      activeTurns: {
        used: summary.quotas.activeTurns.used,
        limit: summary.quotas.activeTurns.limit,
      },
      activeRuntimes: {
        used: summary.quotas.activeRuntimes.used,
        limit: summary.quotas.activeRuntimes.limit,
      },
      outputCaptureBytes: {
        used: summary.quotas.outputCaptureBytes.used,
        ...(summary.quotas.outputCaptureBytes.held !== undefined
          ? { held: summary.quotas.outputCaptureBytes.held }
          : {}),
        limit: summary.quotas.outputCaptureBytes.limit,
      },
      ...(summary.quotas.extensionPackageBytes
        ? {
            extensionPackageBytes: {
              used: summary.quotas.extensionPackageBytes.used,
              limit: summary.quotas.extensionPackageBytes.limit,
            },
          }
        : {}),
      ...(summary.quotas.activeWorktrees
        ? {
            activeWorktrees: {
              used: summary.quotas.activeWorktrees.used,
              limit: summary.quotas.activeWorktrees.limit,
            },
          }
        : {}),
      ...(summary.quotas.rateLimitRejections1h !== undefined
        ? { rateLimitRejections1h: summary.quotas.rateLimitRejections1h }
        : {}),
    },
    attentionCounts: {
      pendingApprovals: summary.attentionCounts.pendingApprovals,
      recoveryBlocked: summary.attentionCounts.recoveryBlocked,
      failedDeliveries: summary.attentionCounts.failedDeliveries,
      quotaPressured: summary.attentionCounts.quotaPressured,
      scheduleGateFailures: summary.attentionCounts.scheduleGateFailures,
      ...(summary.attentionCounts.retryingTurns !== undefined
        ? { retryingTurns: summary.attentionCounts.retryingTurns }
        : {}),
    },
    workspaces: summary.workspaces.map((ws) => ({
      workspaceId: ws.workspaceId,
      displayName: ws.displayName,
      role: ws.role,
      runtimeState: ws.runtimeState,
      storageState: ws.storageState,
      ...(ws.isolationLevel !== undefined
        ? { isolationLevel: ws.isolationLevel }
        : {}),
      ...(ws.logicalNodeName !== undefined
        ? { logicalNodeName: ws.logicalNodeName }
        : {}),
      activeSessions: ws.activeSessions,
      runningTurns: ws.runningTurns,
      queuedMessages: ws.queuedMessages,
      ...(ws.lastHealthAt !== undefined
        ? { lastHealthAt: ws.lastHealthAt }
        : {}),
    })),
    channels: summary.channels.map((ch) => ({
      channelId: ch.channelId,
      kind: ch.kind,
      state: ch.state,
      pendingDeliveries: ch.pendingDeliveries,
      failedDeliveries: ch.failedDeliveries,
    })),
    schedulesSummary: {
      enabledCount: summary.schedulesSummary.enabledCount,
      blockedCount: summary.schedulesSummary.blockedCount,
      ...(summary.schedulesSummary.succeeded24h !== undefined
        ? { succeeded24h: summary.schedulesSummary.succeeded24h }
        : {}),
      failed24h: summary.schedulesSummary.failed24h,
      ...(summary.schedulesSummary.missed24h !== undefined
        ? { missed24h: summary.schedulesSummary.missed24h }
        : {}),
      ...(summary.schedulesSummary.gateFailures24h !== undefined
        ? { gateFailures24h: summary.schedulesSummary.gateFailures24h }
        : {}),
    },
    prWatchSummary: {
      ...(summary.prWatchSummary.activeBindings !== undefined
        ? { activeBindings: summary.prWatchSummary.activeBindings }
        : {}),
      ...(summary.prWatchSummary.degradedBindings !== undefined
        ? { degradedBindings: summary.prWatchSummary.degradedBindings }
        : {}),
    },
    ...(performance
      ? {
          performance: {
            window: performance.window,
            primaryAttributionCode: performance.primaryAttributionCode,
            kpis: { ...performance.kpis },
            failureBreakdown: { ...performance.failureBreakdown },
          },
        }
      : {}),
    incidents: (incidents ?? []).map((item) => ({
      kind: item.kind,
      workspaceId: item.workspaceId,
      errorCode: item.errorCode,
      remediationKey: item.remediationKey,
      ...(item.requestId ? { requestId: item.requestId } : {}),
      ...(item.traceparent ? { traceparent: item.traceparent } : {}),
      occurredAt: item.occurredAt,
    })),
  };
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value == null ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildManagedUsageCsv(
  usage: ManagedStatusUsageResponse,
): string {
  const header = [
    'dimension',
    'key',
    'label',
    'total_tokens',
    'requests',
    'share',
    'cache_read_rate',
  ].join(',');
  const lines: string[] = [header];
  const pushBuckets = (
    dimension: string,
    buckets: ManagedStatusUsageResponse['byModel'],
  ) => {
    for (const bucket of buckets) {
      const rate =
        bucket.cacheHitUnknown || bucket.cacheReadRate == null
          ? 'unavailable'
          : bucket.cacheReadRate.toFixed(4);
      lines.push(
        [
          escapeCsvCell(dimension),
          escapeCsvCell(bucket.key),
          escapeCsvCell(bucket.label ?? bucket.key),
          escapeCsvCell(bucket.totalTokens),
          escapeCsvCell(bucket.requests),
          escapeCsvCell(bucket.share.toFixed(4)),
          escapeCsvCell(rate),
        ].join(','),
      );
    }
  };
  pushBuckets('model', usage.byModel);
  pushBuckets('workspace', usage.byWorkspace);
  pushBuckets('source', usage.bySource);
  return lines.join('\n');
}
