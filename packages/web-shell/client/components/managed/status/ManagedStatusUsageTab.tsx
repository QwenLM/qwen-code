/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import {
  USAGE_DASHBOARD_HEATMAP_DAYS,
  UsageDashboardView,
  type UsageDashboardBreakdownRow,
  type UsageDashboardSnapshot,
} from '../../dialogs/UsageDashboardView';
import { Button } from '../../ui/button';
import { buildManagedUsageCsv } from './managed-status-format';
import {
  interpolateStatusMessage,
  useManagedStatusMessages,
  type ManagedStatusMessages,
} from './managed-status-messages';
import type {
  ManagedStatusProvider,
  ManagedStatusUsageBucket,
  ManagedStatusUsageRange,
  ManagedStatusUsageResponse,
} from './managed-status-types';
import { useManagedStatusUsage } from './use-managed-status';
import styles from './ManagedStatus.module.css';

interface ManagedStatusUsageTabProps {
  statusProvider: ManagedStatusProvider;
  clientId: string;
  workspaceId?: string;
  active: boolean;
}

function sourceDisplayLabel(
  key: string,
  fallback: string | undefined,
  msg: ManagedStatusMessages,
): string {
  switch (key) {
    case 'main':
      return msg.usageSourceMain;
    case 'child_agent':
      return msg.usageSourceChildAgent;
    case 'schedule_channel':
      return msg.usageSourceScheduleChannel;
    case 'side_query_compression':
      return msg.usageSourceSideQuery;
    default:
      return fallback ?? key;
  }
}

function toBreakdownRows(
  buckets: readonly ManagedStatusUsageBucket[],
  labelMapper?: (bucket: ManagedStatusUsageBucket) => string,
): UsageDashboardBreakdownRow[] {
  return buckets.map((bucket) => ({
    key: bucket.key,
    label: labelMapper ? labelMapper(bucket) : (bucket.label ?? bucket.key),
    totalTokens: bucket.totalTokens,
    share: bucket.share,
    cacheReadRate: bucket.cacheReadRate,
    cacheHitUnknown: Boolean(
      bucket.cacheHitUnknown || bucket.cacheReadRate == null,
    ),
    requests: bucket.requests,
  }));
}

function adaptManagedUsageToSnapshot(
  usage: ManagedStatusUsageResponse,
  msg: ManagedStatusMessages,
): UsageDashboardSnapshot {
  const heatmapRecord: UsageDashboardSnapshot['heatmap'] = {};
  for (const point of usage.heatmap) {
    heatmapRecord[point.date] = {
      tokens: point.tokens,
      cacheReadRate: point.cacheReadRate ?? null,
    };
  }
  const modelRows = toBreakdownRows(usage.byModel);
  const workspaceRows = toBreakdownRows(usage.byWorkspace);
  const sourceRows = toBreakdownRows(usage.bySource, (bucket) =>
    sourceDisplayLabel(bucket.key, bucket.label, msg),
  );

  return {
    generatedAt: new Date(usage.capturedAt || Date.now()).toISOString(),
    range: usage.range,
    summary: {
      totalTokens: usage.totals.totalTokens,
      inputTokens: usage.totals.inputTokens,
      outputTokens: usage.totals.outputTokens,
      cachedTokens: usage.totals.cachedTokens,
      requests: usage.totals.requests,
      sessions: usage.totals.sessions,
      cacheReadRate: usage.cacheCoverage.cacheHitUnknown
        ? null
        : usage.cacheCoverage.cacheReadRate,
      cacheHitUnknown: usage.cacheCoverage.cacheHitUnknown,
    },
    models: modelRows,
    dimensions: [
      {
        id: 'model',
        label: msg.usageByModel,
        sectionTitle: msg.usageByModelTitle,
        rows: modelRows,
      },
      {
        id: 'workspace',
        label: msg.usageByWorkspace,
        sectionTitle: msg.usageByWorkspaceTitle,
        rows: workspaceRows,
      },
      {
        id: 'source',
        label: msg.usageBySource,
        sectionTitle: msg.usageBySourceTitle,
        rows: sourceRows,
      },
    ],
    daily: usage.dailySeries,
    heatmap: heatmapRecord,
    heatmapDays: usage.heatmapDays ?? USAGE_DASHBOARD_HEATMAP_DAYS,
  };
}

function downloadCsv(filename: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(href);
}

export function ManagedStatusUsageTab({
  statusProvider,
  clientId,
  workspaceId,
  active,
}: ManagedStatusUsageTabProps) {
  const msg = useManagedStatusMessages();
  const [range, setRange] = useState<ManagedStatusUsageRange>('today');
  const { data, loading, error, reload } = useManagedStatusUsage({
    statusProvider,
    clientId,
    workspaceId,
    range,
    heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS,
    active,
  });

  const snapshot = useMemo(
    () => (data ? adaptManagedUsageToSnapshot(data, msg) : undefined),
    [data, msg],
  );

  const partialCacheNotice =
    data &&
    !data.cacheCoverage.cacheHitUnknown &&
    data.cacheCoverage.totalRequests > 0 &&
    data.cacheCoverage.knownRequests < data.cacheCoverage.totalRequests ? (
      <div className={styles.noticeBanner} data-managed-usage-cache-notice>
        {interpolateStatusMessage(msg.usageCachePartialNotice, {
          known: data.cacheCoverage.knownRequests,
          total: data.cacheCoverage.totalRequests,
        })}
      </div>
    ) : null;

  const handleExportCsv = () => {
    if (!data) return;
    const csv = buildManagedUsageCsv(data);
    downloadCsv(`managed-usage-${data.range}.csv`, csv);
  };

  return (
    <UsageDashboardView
      snapshot={snapshot}
      loading={loading}
      error={error}
      range={range}
      onRangeChange={setRange}
      onRefresh={() => void reload()}
      onRetry={() => void reload()}
      notice={partialCacheNotice}
      cacheUnavailableLabel={msg.usageCacheUnavailable}
      cacheUnavailableHint={msg.usageCacheUnavailableHint}
      dimensionGroupLabel={msg.usageDimensionLabel}
      emptyDimensionLabel={msg.usageEmptyDimension}
      showSessions={false}
      heroActions={
        data ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportCsv}
          >
            {msg.usageExportCsv}
          </Button>
        ) : undefined
      }
    />
  );
}
