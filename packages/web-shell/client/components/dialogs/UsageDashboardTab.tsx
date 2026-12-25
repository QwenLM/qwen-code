/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { McpAppReadOnlyContext } from '../../mcpAppHostContext';
import type { GeneratedUiPage } from '../../generated-ui/use-generated-ui-analysis';
import { observeUsageDashboard } from '../../generated-ui/usage-snapshot';
import { ErrorBoundary } from '../ErrorBoundary';
import { Button } from '../ui/button';
import { UsageEstimates } from './UsageEstimates';
import { usageAnalysisMessages } from './usage-analysis-messages';
import {
  useUsageDashboard,
  type DaemonUsageDashboard,
  type DaemonUsageRange,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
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
  };
}

function shiftDay(key: string, offset: number): string {
  const date = new Date(key);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/**
 * Daemon Status "统计 / Usage" tab: thin wrapper over the backend-neutral
 * {@link UsageDashboardView}, preserving single-host Daemon period toggles,
 * calendar day navigation, on-demand aggregation, and local estimates/custom
 * analysis.
 */
export function UsageDashboardTab({
  analysisHost,
}: { analysisHost?: Omit<GeneratedUiPage, 'usage'> } = {}) {
  const { language } = useI18n();
  const analysisLabels = usageAnalysisMessages[language];
  const analysisId = useId();
  const [analyze, setAnalyze] = useState(false);
  const readOnly = useContext(McpAppReadOnlyContext);
  const showAnalysis = !readOnly && import.meta.env.MODE !== 'transcript';
  const [range, setRange] = useState<DaemonUsageRange>('today');
  const [date, setDate] = useState<string>();
  const queryKey = `${range}:${date ?? ''}`;
  const forcedQuery = useRef<string | null>(null);
  useEffect(() => {
    forcedQuery.current = null;
  }, [queryKey]);
  const { dashboard, loading, error, reload, progress } = useUsageDashboard({
    range,
    date,
    heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS,
    autoLoad: true,
  });
  useEffect(() => {
    if (dashboard) observeUsageDashboard(dashboard);
    if (!loading && !error) forcedQuery.current = null;
  }, [dashboard, loading, error]);
  const snapshot = useMemo(
    () => (dashboard ? adaptDaemonDashboard(dashboard) : undefined),
    [dashboard],
  );

  const today = dashboard?.recentDaily?.at(-1)?.date;
  const yesterday = today && shiftDay(today, -1);
  const estimateDate = date === 'yesterday' ? yesterday : date;
  const estimateDashboard =
    dashboard &&
    dashboard.range === range &&
    (dashboard.date ?? undefined) === estimateDate
      ? dashboard
      : undefined;
  // Keep the editor mounted through failed refreshes, but detach the snapshot.
  const estimates = showAnalysis && analyze && (
    <ErrorBoundary
      key={JSON.stringify([
        analysisHost?.baseUrl,
        analysisHost?.workspace.id,
        analysisHost?.workspace.workspaceGeneration,
      ])}
      label="usage-estimates"
      fallback={
        <p id={analysisId} role="status">
          {analysisLabels.invalid}
        </p>
      }
    >
      <UsageEstimates
        id={analysisId}
        dashboard={error ? undefined : estimateDashboard}
        host={analysisHost}
        refreshing={loading}
        range={range}
        date={estimateDate}
      />
    </ErrorBoundary>
  );

  return (
    <UsageDashboardView
      snapshot={snapshot}
      loading={loading}
      error={error}
      progress={progress}
      range={range}
      onRangeChange={setRange}
      onRefresh={() => {
        forcedQuery.current = queryKey;
        void reload();
      }}
      onRetry={() => void reload({ refresh: forcedQuery.current === queryKey })}
      estimates={estimates}
      heroActions={
        showAnalysis ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            aria-expanded={analyze}
            aria-controls={analyze ? analysisId : undefined}
            onClick={() => setAnalyze(!analyze)}
          >
            {analysisLabels.title}
          </Button>
        ) : undefined
      }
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
