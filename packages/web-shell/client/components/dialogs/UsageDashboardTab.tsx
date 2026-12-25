/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import {
  useUsageDashboard,
  type DaemonUsageDashboard,
  type DaemonUsageRange,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  USAGE_DASHBOARD_HEATMAP_DAYS,
  UsageDashboardView,
  type UsageDashboardSnapshot,
} from './UsageDashboardView';

export { USAGE_DASHBOARD_HEATMAP_DAYS };

function adaptDaemonDashboard(
  dashboard: DaemonUsageDashboard,
): UsageDashboardSnapshot {
  return {
    generatedAt: dashboard.generatedAt,
    range: dashboard.range,
    date: dashboard.date,
    summary: {
      totalTokens: dashboard.summary.totalTokens,
      inputTokens: dashboard.summary.inputTokens,
      outputTokens: dashboard.summary.outputTokens,
      cachedTokens: dashboard.summary.cachedTokens,
      thoughtsTokens: dashboard.summary.thoughtsTokens,
      requests: dashboard.summary.requests,
      sessions: dashboard.summary.sessions,
      toolCalls: dashboard.summary.toolCalls,
      linesAdded: dashboard.summary.linesAdded,
      linesRemoved: dashboard.summary.linesRemoved,
      cacheReadRate: dashboard.summary.cacheReadRate,
    },
    models: dashboard.models.map((m) => ({
      key: m.model,
      label: m.model,
      totalTokens: m.totalTokens,
      share: m.share,
      cacheReadRate: m.cacheReadRate,
    })),
    skills: dashboard.skills,
    daily: dashboard.daily,
    recentDaily: dashboard.recentDaily,
    heatmap: dashboard.heatmap,
    heatmapDays: dashboard.heatmapDays,
    hourly: dashboard.hourly,
    errors: dashboard.errors,
    quotaWindows: dashboard.quotaWindows,
  };
}

/**
 * Daemon Status "统计 / Usage" tab: thin wrapper over the backend-neutral
 * {@link UsageDashboardView}, preserving single-host Daemon period toggles,
 * calendar day navigation, and on-demand aggregation.
 */
export function UsageDashboardTab() {
  const [range, setRange] = useState<DaemonUsageRange>('today');
  const [date, setDate] = useState<string>();
  const { dashboard, loading, error, reload, progress } = useUsageDashboard({
    range,
    date,
    heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS,
    autoLoad: true,
  });

  const snapshot = useMemo(
    () => (dashboard ? adaptDaemonDashboard(dashboard) : undefined),
    [dashboard],
  );

  return (
    <UsageDashboardView
      snapshot={snapshot}
      loading={loading}
      error={error}
      progress={progress}
      range={range}
      onRangeChange={setRange}
      onRefresh={() => void reload()}
      onRetry={() => void reload({ refresh: false })}
      dayControls={{
        date,
        onSelectDay: (day) => {
          setDate(day);
          setRange('today');
        },
        onClearDate: () => setDate(undefined),
        onReloadDay: () => void reload({ refresh: false }),
      }}
    />
  );
}
