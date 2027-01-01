/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useI18n } from '../../i18n';
import {
  cacheReadPercent,
  clampCacheReadRate,
  formatCacheReadRate,
  formatMegaTokens,
} from '../../utils/formatTokenCount';
import { HourlyUsage } from './HourlyUsage';
import { TokenHeatmap } from './TokenHeatmap';
import { SvgLineChart } from './SvgLineChart';
import { UsageErrorsView } from './UsageErrorsView';
import { UsageQuotaWindows } from './UsageQuotaWindows';
import { dayMs, shiftDay, shortDay, shortDayMs } from './usage-dashboard-dates';
import {
  usageDashboardMessages,
  type UsageDashboardMessages,
} from './usage-dashboard-messages';
import { usageErrorsMessages } from './usage-errors-messages';
import errorStyles from './UsageErrorsView.module.css';
import styles from './UsageDashboardTab.module.css';

// The heatmap window as one semantic constant: the sub-label uses the month
// count directly, and the day count (for the day-bucketed API) is derived from
// it, so the label and the requested window can never drift.
const HEATMAP_MONTHS = 12;
// 30.44 = average days per month, so 12 months ≈ 365 days.
export const USAGE_DASHBOARD_HEATMAP_DAYS = Math.round(HEATMAP_MONTHS * 30.44);

const VIEW_TABS = ['overview', 'errors'] as const;
type UsageView = (typeof VIEW_TABS)[number];
const VIEW_TAB_IDS: Record<UsageView, string> = {
  overview: 'usage-view-tab-overview',
  errors: 'usage-view-tab-errors',
};
const VIEW_PANEL_IDS: Record<UsageView, string> = {
  overview: 'usage-view-panel-overview',
  errors: 'usage-view-panel-errors',
};

export type UsageDashboardRange = 'today' | 'week' | 'month';

export interface UsageDashboardSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  thoughtsTokens?: number;
  requests: number;
  sessions: number;
  toolCalls?: number;
  linesAdded?: number;
  linesRemoved?: number;
  /** Null when cache telemetry is unavailable (honest N/A instead of 0%). */
  cacheReadRate: number | null;
  /** Explicit flag indicating cache hit telemetry was not reported. */
  cacheHitUnknown?: boolean;
}

export interface UsageDashboardBreakdownRow {
  /** Stable identifier (model id, workspace id, or source key). */
  key: string;
  /** Human-readable display label; falls back to `key`. */
  label?: string;
  totalTokens: number;
  /** Share of total tokens in this dimension (0..1). */
  share: number;
  /** Cache read rate (0..1), or null when unavailable. */
  cacheReadRate: number | null;
  /** When true, omit cache overlay bar and render honest unavailable meta. */
  cacheHitUnknown?: boolean;
  /** Optional request count for supplementary context. */
  requests?: number;
}

export interface UsageDashboardDimension {
  id: string;
  label: string;
  sectionTitle?: string;
  sectionSub?: string;
  rows: readonly UsageDashboardBreakdownRow[];
}

export interface UsageDashboardDailyPoint {
  date: string;
  tokens: number;
  sessions: number;
  requests?: number;
}

export interface UsageDashboardHeatmapDay {
  tokens: number;
  /** Cache read rate (0..1), or null when cache telemetry is unavailable. */
  cacheReadRate: number | null;
}

export interface UsageDashboardHourlyBucket {
  hour: number;
  status: 'past' | 'current' | 'future' | 'skipped';
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  requests: number;
  sessions: number;
  models: ReadonlyArray<{ model: string; totalTokens: number }>;
}

export interface UsageDashboardHourly {
  date: string;
  partial?: boolean;
  hours: readonly UsageDashboardHourlyBucket[];
}

export interface UsageDashboardSkillRow {
  name: string;
  count: number;
}

export interface UsageDashboardErrorReason {
  reason: string;
  count: number;
  share: number;
}

export interface UsageDashboardErrorDay {
  date: string;
  failed: number;
  requests: number;
  errorRate: number;
}

export interface UsageDashboardErrorModel {
  model: string;
  failed: number;
  requests: number;
  errorRate: number;
  topReason: string;
}

export interface UsageDashboardErrors {
  totalRequests: number;
  totalFailed: number;
  errorRate: number;
  byReason: UsageDashboardErrorReason[];
  daily: UsageDashboardErrorDay[];
  byModel: UsageDashboardErrorModel[];
}

export type UsageDashboardQuotaWindowStatus =
  | 'normal'
  | 'warning'
  | 'critical'
  | 'exhausted'
  | 'throttled';

export type UsageDashboardQuotaWindowSource =
  | 'subscription_quota'
  | 'quota_error_message'
  | 'ratelimit_headers'
  | 'retry_after';

export interface UsageDashboardQuotaWindow {
  id: string;
  provider: string;
  model?: string;
  tier?: string;
  window: string;
  label?: string;
  utilization?: number;
  remaining?: number;
  limit?: number;
  unit?: 'requests' | 'tokens';
  status: UsageDashboardQuotaWindowStatus;
  resetAt?: string;
  observedAt: string;
  source: UsageDashboardQuotaWindowSource;
}

export interface UsageDashboardSnapshot {
  generatedAt?: string;
  range: UsageDashboardRange;
  date?: string;
  summary: UsageDashboardSummary;
  models: readonly UsageDashboardBreakdownRow[];
  /** Optional selectable breakdown dimensions (e.g. model / workspace / source). */
  dimensions?: readonly UsageDashboardDimension[];
  skills?: readonly UsageDashboardSkillRow[];
  daily: readonly UsageDashboardDailyPoint[];
  recentDaily?: readonly UsageDashboardDailyPoint[];
  heatmap: Record<string, UsageDashboardHeatmapDay>;
  heatmapDays: number;
  hourly?: UsageDashboardHourly;
  errors?: UsageDashboardErrors;
  quotaWindows?: readonly UsageDashboardQuotaWindow[];
}

export type UsageDashboardProgressStage =
  | 'history'
  | 'ledgers'
  | 'discovering'
  | 'scanning'
  | 'aggregating';

export interface UsageDashboardProgressState {
  stage: UsageDashboardProgressStage;
  scannedFiles?: number;
  totalFiles?: number;
  cachedFiles?: number;
  skippedFiles?: number;
  completedRoots?: number;
  totalRoots?: number;
  elapsedMs?: number;
}

export interface UsageDashboardDayControls {
  date: string | undefined;
  onSelectDay: (day: string) => void;
  onClearDate: () => void;
  onReloadDay: () => void;
}

export interface UsageDashboardViewProps {
  snapshot: UsageDashboardSnapshot | undefined;
  loading: boolean;
  error: Error | null | undefined;
  /** Optional scan-stage progress for backends that report it (daemon usage scan). */
  progress?: UsageDashboardProgressState;
  range: UsageDashboardRange;
  onRangeChange: (range: UsageDashboardRange) => void;
  onRefresh: () => void;
  onRetry?: () => void;
  dayControls?: UsageDashboardDayControls;
  heroActions?: ReactNode;
  notice?: ReactNode;
  estimates?: ReactNode;
  cacheUnavailableLabel?: string;
  cacheUnavailableHint?: string;
  dimensionGroupLabel?: string;
  emptyDimensionLabel?: string;
  /** Whether the data source tracks session counts; false hides sessions metrics. */
  showSessions?: boolean;
}

const RANGES: readonly UsageDashboardRange[] = ['today', 'week', 'month'];
const PERIOD_LABEL_KEY: Record<UsageDashboardRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.period7d',
  month: 'daemon.usage.period30d',
};
const HERO_LABEL_KEY: Record<UsageDashboardRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.rangeWeek',
  month: 'daemon.usage.rangeMonth',
};
const RANGE_WORD_KEY: Record<UsageDashboardRange, string> = {
  today: 'daemon.usage.rangeWordToday',
  week: 'daemon.usage.rangeWordWeek',
  month: 'daemon.usage.rangeWordMonth',
};

const RANK_COLORS = [
  '#3b82f6',
  '#14b8a6',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#22c55e',
  '#06b6d4',
  '#ec4899',
];

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className={styles.stat}>
      <div className={styles.statValue}>{value.toLocaleString()}</div>
      <div className={styles.statLabel}>{label}</div>
    </div>
  );
}

function Metric({
  accent,
  value,
  label,
  hint,
}: {
  accent: 'input' | 'output' | 'cache';
  value: string;
  label: string;
  hint: string;
}) {
  return (
    <div className={styles.metric}>
      <div className={styles.metricHead}>
        <span className={`${styles.tick} ${styles[`tick_${accent}`]}`} />
        <span className={styles.metricLabel}>{label}</span>
      </div>
      <div className={styles.metricValue}>{value}</div>
      <div className={styles.metricHint}>{hint}</div>
    </div>
  );
}

function BreakdownRow({
  rank,
  row,
  color,
  cacheUnavailableLabel,
}: {
  rank: number;
  row: UsageDashboardBreakdownRow;
  color: string;
  cacheUnavailableLabel: string;
}) {
  const { t } = useI18n();
  const sharePct = Math.max(0, Math.min(100, row.share * 100));
  const cacheUnknown = Boolean(
    row.cacheHitUnknown || row.cacheReadRate == null,
  );
  const cachePct = cacheUnknown
    ? 0
    : clampCacheReadRate(row.cacheReadRate!) * 100;
  const displayName = row.label ?? row.key;
  return (
    <div className={styles.modelRow}>
      <div className={styles.modelHead}>
        <span className={styles.modelRank} style={{ color }}>
          {String(rank).padStart(2, '0')}
        </span>
        <div className={styles.modelMeta}>
          <div className={styles.modelName}>{displayName}</div>
          <div className={styles.modelSub}>
            {cacheUnknown
              ? `${formatMegaTokens(row.totalTokens)} · ${cacheUnavailableLabel}`
              : t('daemon.usage.modelMeta', {
                  tokens: formatMegaTokens(row.totalTokens),
                  cache: cacheReadPercent(row.cacheReadRate!),
                })}
          </div>
        </div>
        <span className={styles.modelShare} style={{ color }}>
          {Math.round(sharePct)}%
        </span>
      </div>
      <div className={styles.modelTrack}>
        <div
          className={styles.modelFill}
          style={{ width: `${sharePct}%`, background: color }}
        >
          {!cacheUnknown && (
            <div
              className={styles.modelFillCache}
              style={{ width: `${cachePct}%` }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function MiniBars({
  points,
  format,
  locale,
}: {
  points: Array<{ label: string; value: number }>;
  format: (n: number) => string;
  locale: string;
}) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <div className={styles.bars}>
      <div className={styles.barsBody}>
        {points.map((p, i) => (
          <div
            key={`${p.label}-${i}`}
            className={styles.barCol}
            title={`${shortDay(p.label, locale)} · ${format(p.value)}`}
          >
            <div
              className={styles.bar}
              style={{ height: `${(p.value / max) * 100}%` }}
            />
          </div>
        ))}
      </div>
      {points.length > 1 && (
        <div className={styles.barsCaption}>
          <span>{shortDay(points[0]!.label, locale)}</span>
          <span>{shortDay(points[points.length - 1]!.label, locale)}</span>
        </div>
      )}
    </div>
  );
}

const INLINE_PROGRESS_DELAY_MS = 300;

function useDelayedFlag(
  active: boolean,
  delayMs: number,
  resetKey: string,
): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (!active) return;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs, resetKey]);
  return visible;
}

function useLoadingElapsedSeconds(
  loading: boolean,
  serverElapsedMs: number | undefined,
  queryKey: string,
): number {
  const startedAtRef = useRef<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!loading) {
      startedAtRef.current = null;
      setElapsedSec(0);
      return;
    }
    startedAtRef.current = Date.now();
    setElapsedSec(0);
    const timer = setInterval(() => {
      if (startedAtRef.current === null) return;
      setElapsedSec(
        Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)),
      );
    }, 1000);
    return () => clearInterval(timer);
  }, [loading, queryKey]);

  useEffect(() => {
    if (!loading || serverElapsedMs === undefined || serverElapsedMs <= 0) {
      return;
    }
    const serverOrigin = Date.now() - serverElapsedMs;
    if (startedAtRef.current === null || serverOrigin < startedAtRef.current) {
      startedAtRef.current = serverOrigin;
    }
    setElapsedSec((prev) => Math.max(prev, Math.floor(serverElapsedMs / 1000)));
  }, [loading, serverElapsedMs, queryKey]);

  return elapsedSec;
}

function stageLabelFor(
  progress: UsageDashboardProgressState | undefined,
  fallbackLabel: string,
  labels: UsageDashboardMessages,
): string {
  if (!progress) return fallbackLabel;
  switch (progress.stage) {
    case 'history':
      return labels.stageHistory;
    case 'ledgers':
      return labels.stageLedgers;
    case 'discovering':
      return labels.stageDiscovering;
    case 'scanning':
      return labels.stageScanning;
    case 'aggregating':
      return labels.stageAggregating;
    default:
      return fallbackLabel;
  }
}

function UsageLoadingProgress({
  progress,
  elapsedSec,
  fallbackLabel,
  labels,
  compact = false,
}: {
  progress?: UsageDashboardProgressState;
  elapsedSec: number;
  fallbackLabel: string;
  labels: UsageDashboardMessages;
  compact?: boolean;
}) {
  const stageLabel = stageLabelFor(progress, fallbackLabel, labels);

  let determinateValue: number | undefined;
  let determinateMax: number | undefined;
  let percent: number | undefined;
  if (
    progress?.stage === 'scanning' &&
    progress.totalFiles !== undefined &&
    progress.totalFiles > 0
  ) {
    determinateMax = progress.totalFiles;
    determinateValue = Math.min(progress.scannedFiles ?? 0, determinateMax);
    percent = Math.min(
      100,
      Math.round((determinateValue / determinateMax) * 100),
    );
  } else if (
    progress?.stage === 'ledgers' &&
    progress.totalRoots !== undefined &&
    progress.totalRoots > 1
  ) {
    determinateMax = progress.totalRoots;
    determinateValue = Math.min(progress.completedRoots ?? 0, determinateMax);
    percent = Math.min(
      100,
      Math.round((determinateValue / determinateMax) * 100),
    );
  }

  const details: string[] = [];
  if (progress) {
    const scanned = progress.scannedFiles ?? 0;
    if (
      progress.totalFiles !== undefined &&
      progress.totalFiles > 0 &&
      (progress.stage === 'scanning' || scanned > 0)
    ) {
      const pct = Math.min(
        100,
        Math.round(
          (Math.min(scanned, progress.totalFiles) / progress.totalFiles) * 100,
        ),
      );
      details.push(labels.scannedOfTotal(scanned, progress.totalFiles, pct));
    } else if (scanned > 0) {
      details.push(labels.scannedCount(scanned));
    }
    if (progress.cachedFiles && progress.cachedFiles > 0) {
      details.push(labels.cachedFiles(progress.cachedFiles));
    }
    if (progress.skippedFiles && progress.skippedFiles > 0) {
      details.push(labels.skippedFiles(progress.skippedFiles));
    }
    if (progress.totalRoots !== undefined && progress.totalRoots > 1) {
      details.push(
        labels.workspacesProgress(
          Math.min(progress.completedRoots ?? 0, progress.totalRoots),
          progress.totalRoots,
        ),
      );
    }
  }

  return (
    <div className={compact ? styles.progressBanner : styles.progressCard}>
      <div className={styles.progressHeader}>
        <span className={styles.progressStage} role="status" aria-live="polite">
          {stageLabel}
        </span>
        {elapsedSec >= 1 && (
          <span className={styles.progressElapsed} dir="ltr" aria-hidden="true">
            {elapsedSec}s
          </span>
        )}
      </div>
      <div
        className={styles.progressTrack}
        role="progressbar"
        aria-label={stageLabel}
        {...(determinateMax !== undefined && determinateValue !== undefined
          ? {
              'aria-valuemin': 0,
              'aria-valuemax': determinateMax,
              'aria-valuenow': determinateValue,
            }
          : {})}
      >
        <div
          className={
            percent !== undefined
              ? styles.progressFill
              : styles.progressFillIndeterminate
          }
          style={percent !== undefined ? { width: `${percent}%` } : undefined}
        />
      </div>
      {details.length > 0 && (
        <div className={styles.progressMeta}>{details.join(' · ')}</div>
      )}
    </div>
  );
}

/**
 * Backend-neutral usage dashboard view shared by single-host Daemon Status and
 * multi-tenant Managed Service Status. Keeps zero daemon SDK coupling while
 * rendering identical summary, heatmap, breakdown, and daily trend primitives.
 */
export function UsageDashboardView({
  snapshot,
  loading,
  error,
  progress,
  range,
  onRangeChange,
  onRefresh,
  onRetry,
  dayControls,
  heroActions,
  notice,
  estimates,
  cacheUnavailableLabel,
  cacheUnavailableHint,
  dimensionGroupLabel,
  emptyDimensionLabel,
  showSessions = true,
}: UsageDashboardViewProps) {
  const { t, language, isRtl } = useI18n();
  const labels = usageDashboardMessages[language];
  const errorMessages = usageErrorsMessages[language];
  const queryKey = `${range}:${dayControls?.date ?? ''}`;
  const elapsedSec = useLoadingElapsedSeconds(
    loading,
    progress?.elapsedMs,
    queryKey,
  );
  const delayedInlineLoading = useDelayedFlag(
    loading && Boolean(snapshot),
    INLINE_PROGRESS_DELAY_MS,
    queryKey,
  );
  const showInlineProgress =
    loading && (delayedInlineLoading || progress !== undefined);
  const [expanded, setExpanded] = useState(false);
  const [lastToday, setLastToday] = useState<string>();
  const [selectedDimensionId, setSelectedDimensionId] = useState<string>();
  const [view, setView] = useState<UsageView>('overview');
  const viewTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const toolbar = useRef<HTMLDivElement>(null);

  const handleViewTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    let next: number;
    if (
      e.key === (isRtl ? 'ArrowLeft' : 'ArrowRight') ||
      e.key === 'ArrowDown'
    ) {
      next = (index + 1) % VIEW_TABS.length;
    } else if (
      e.key === (isRtl ? 'ArrowRight' : 'ArrowLeft') ||
      e.key === 'ArrowUp'
    ) {
      next = (index - 1 + VIEW_TABS.length) % VIEW_TABS.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = VIEW_TABS.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    setView(VIEW_TABS[next]!);
    viewTabRefs.current[next]?.focus();
  };

  const dimensions = snapshot?.dimensions;
  useEffect(() => {
    if (!dimensions?.length) return;
    if (
      !selectedDimensionId ||
      !dimensions.some((d) => d.id === selectedDimensionId)
    ) {
      setSelectedDimensionId(dimensions[0]!.id);
    }
  }, [dimensions, selectedDimensionId]);

  const resolvedCacheUnavailable =
    cacheUnavailableLabel ?? `${labels.cache}: ${t('tokenUsage.unknown')}`;

  // Keep the backend calendar available while the next query loads or fails.
  const today = snapshot ? snapshot.recentDaily?.at(-1)?.date : lastToday;
  if (today !== lastToday) setLastToday(today);
  const yesterday = today && shiftDay(today, -1);
  const date = dayControls?.date;
  const current = date === 'yesterday' ? yesterday : (date ?? today);
  const earliest = today && shiftDay(today, -365);
  const failedCount = snapshot?.errors?.totalFailed ?? 0;
  const errorsSupported = snapshot?.errors !== undefined;
  const showViewTabs = errorsSupported && !error;
  const activeView: UsageView =
    view === 'errors' && errorsSupported ? 'errors' : 'overview';
  const panelProps = showViewTabs
    ? {
        role: 'tabpanel' as const,
        id: VIEW_PANEL_IDS[activeView],
        'aria-labelledby': VIEW_TAB_IDS[activeView],
        tabIndex: 0,
      }
    : {};

  const periodToggle = (
    <div className={styles.toolbar} ref={toolbar}>
      {showViewTabs && (
        <div
          className={`${styles.segmented} ${styles.viewTabs}`}
          role="tablist"
          aria-label={errorMessages.viewSwitchLabel}
        >
          <button
            ref={(el) => {
              viewTabRefs.current[0] = el;
            }}
            type="button"
            role="tab"
            id={VIEW_TAB_IDS.overview}
            className={styles.segment}
            aria-selected={activeView === 'overview'}
            aria-controls={VIEW_PANEL_IDS.overview}
            tabIndex={activeView === 'overview' ? 0 : -1}
            onClick={() => setView('overview')}
            onKeyDown={(e) => handleViewTabKeyDown(e, 0)}
          >
            {errorMessages.overview}
          </button>
          <button
            ref={(el) => {
              viewTabRefs.current[1] = el;
            }}
            type="button"
            role="tab"
            id={VIEW_TAB_IDS.errors}
            className={styles.segment}
            aria-selected={activeView === 'errors'}
            aria-controls={VIEW_PANEL_IDS.errors}
            tabIndex={activeView === 'errors' ? 0 : -1}
            onClick={() => setView('errors')}
            onKeyDown={(e) => handleViewTabKeyDown(e, 1)}
          >
            {errorMessages.errors}
            {failedCount > 0 && (
              <span className={errorStyles.viewCount}>
                {failedCount.toLocaleString()}
              </span>
            )}
          </button>
        </div>
      )}
      {dayControls && today && current && yesterday && (
        <div className={styles.dayControls}>
          <button
            type="button"
            className={styles.refresh}
            aria-pressed={current === yesterday}
            onClick={() =>
              date === 'yesterday'
                ? dayControls.onReloadDay()
                : dayControls.onSelectDay('yesterday')
            }
          >
            {labels.yesterday}
          </button>
          <button
            type="button"
            className={styles.refresh}
            aria-label={labels.previousDay}
            disabled={current === earliest}
            onClick={() =>
              dayControls.onSelectDay(
                date ? shiftDay(current, -1) : 'yesterday',
              )
            }
          >
            ‹
          </button>
          <input
            type="date"
            aria-label={labels.date}
            value={range === 'today' ? current : ''}
            min={earliest}
            max={today}
            onChange={({ currentTarget }) => {
              if (currentTarget.value && currentTarget.validity.valid) {
                dayControls.onSelectDay(currentTarget.value);
              }
            }}
          />
          <button
            type="button"
            className={styles.refresh}
            aria-label={labels.nextDay}
            disabled={current === today}
            onClick={() => dayControls.onSelectDay(shiftDay(current, 1))}
          >
            ›
          </button>
        </div>
      )}
      <div
        className={styles.segmented}
        role="group"
        aria-label={t('daemon.usage.rangeGroup')}
      >
        {RANGES.map((r) => (
          <button
            key={r}
            type="button"
            className={styles.segment}
            aria-pressed={!date && r === range}
            onClick={() => {
              dayControls?.onClearDate();
              onRangeChange(r);
            }}
          >
            {t(PERIOD_LABEL_KEY[r])}
          </button>
        ))}
      </div>
    </div>
  );

  if (!snapshot || error) {
    return (
      <div className={styles.usage}>
        {periodToggle}
        <div className={styles.panel}>
          {loading ? (
            <div className={styles.state}>
              <UsageLoadingProgress
                progress={progress}
                elapsedSec={elapsedSec}
                fallbackLabel={t('daemon.usage.loading')}
                labels={labels}
              />
            </div>
          ) : error ? (
            <div className={styles.state}>
              <div>
                {t('daemon.usage.failed')}: {error.message}
              </div>
              <button
                type="button"
                className={styles.refresh}
                onClick={() => (onRetry ? onRetry() : onRefresh())}
                disabled={loading}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <div className={styles.state}>{t('daemon.usage.empty')}</div>
          )}
          {estimates}
        </div>
      </div>
    );
  }

  const { summary, models, daily, heatmap, heatmapDays } = snapshot;
  const heatmapMonths = Math.max(1, Math.round(heatmapDays / 30));
  const skills = snapshot.skills ?? [];
  const hasChanges =
    summary.linesAdded !== undefined || summary.linesRemoved !== undefined;
  const changes = (summary.linesAdded ?? 0) + (summary.linesRemoved ?? 0);
  const hasHeatmap = summary.totalTokens > 0 || Object.keys(heatmap).length > 0;
  const rangeWord = snapshot.date ?? t(RANGE_WORD_KEY[snapshot.range]);
  const summaryCacheUnknown = Boolean(
    summary.cacheHitUnknown || summary.cacheReadRate == null,
  );
  const rows = snapshot.recentDaily?.slice(expanded ? -30 : -7).reverse();
  const peak = Math.max(1, ...(rows ?? []).map((row) => row.tokens));
  const history = rows && rows.length > 0 && (
    <section className={styles.section} aria-label={labels.history}>
      <div className={styles.historyHeading}>
        <h4 className={styles.sectionTitle}>{labels.history}</h4>
        <span dir="ltr" className={styles.sectionSub}>
          {rows.at(-1)!.date.slice(5)} – {rows[0]!.date.slice(5)}
        </span>
        <button
          type="button"
          className={styles.refresh}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {t(expanded ? 'common.collapse' : 'common.expand')}
        </button>
      </div>
      <div
        className={`${styles.dayRow} ${showSessions ? '' : styles.dayRowNoSessions}`}
      >
        <span>{labels.date}</span>
        <span>{t('daemon.usage.dailyTokensTitle')}</span>
        {showSessions && <span>{t('daemon.usage.sessions')}</span>}
        <span>{labels.cache}</span>
      </div>
      {rows.map((row) => {
        const cache = heatmap[row.date]?.cacheReadRate;
        return (
          <button
            key={row.date}
            type="button"
            className={`${styles.dayRow} ${showSessions ? '' : styles.dayRowNoSessions}`}
            aria-pressed={
              snapshot.range === 'today' &&
              row.date === (snapshot.date ?? today)
            }
            onClick={() => {
              dayControls?.onSelectDay(row.date);
              toolbar.current?.scrollIntoView?.({ block: 'start' });
            }}
          >
            <span
              aria-hidden="true"
              className={styles.dayFill}
              style={{ width: `${(row.tokens / peak) * 100}%` }}
            />
            <time dateTime={row.date} dir="ltr">
              {row.date.slice(5)}
            </time>
            <span>{formatMegaTokens(row.tokens)}</span>
            {showSessions && <span>{row.sessions.toLocaleString()}</span>}
            <span>{formatCacheReadRate(cache)}</span>
          </button>
        );
      })}
    </section>
  );
  const timeline = (
    <>
      {history}
      <section className={styles.section}>
        <h4 className={styles.sectionTitle}>
          {t('daemon.usage.heatmapTitle')}
        </h4>
        <div className={styles.sectionSub}>
          {t('daemon.usage.heatmapSub', { months: heatmapMonths })}
        </div>
        {hasHeatmap ? (
          <TokenHeatmap heatmap={heatmap} days={heatmapDays} />
        ) : (
          <div className={styles.state}>{t('daemon.usage.empty')}</div>
        )}
      </section>
    </>
  );

  const activeDimension = dimensions?.length
    ? (dimensions.find((d) => d.id === selectedDimensionId) ?? dimensions[0]!)
    : undefined;

  if (activeView === 'errors') {
    const errorsRangeLabel = (
      <>
        {snapshot.date ?? t(HERO_LABEL_KEY[snapshot.range])}
        {daily.length > 1 && (
          <span dir="ltr">
            {' '}
            · {daily[0]!.date.slice(5)} – {daily.at(-1)!.date.slice(5)}
          </span>
        )}
      </>
    );
    return (
      <div className={styles.usage} aria-busy={loading}>
        {periodToggle}
        <div className={styles.panel} {...panelProps}>
          {notice}
          {showInlineProgress && (
            <UsageLoadingProgress
              progress={progress}
              elapsedSec={elapsedSec}
              fallbackLabel={t('daemon.usage.loading')}
              labels={labels}
              compact
            />
          )}
          <UsageErrorsView
            errors={snapshot.errors}
            quotaWindows={snapshot.quotaWindows}
            totalRequestsFallback={summary.requests}
            rangeLabel={errorsRangeLabel}
            onRefresh={onRefresh}
            loading={loading}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.usage} aria-busy={loading}>
      {periodToggle}
      <div className={styles.panel} {...panelProps}>
        {notice}
        {showInlineProgress && (
          <UsageLoadingProgress
            progress={progress}
            elapsedSec={elapsedSec}
            fallbackLabel={t('daemon.usage.loading')}
            labels={labels}
            compact
          />
        )}

        <header className={styles.hero}>
          <div className={styles.heroMain}>
            <div className={styles.heroLabel}>
              {snapshot.date ?? t(HERO_LABEL_KEY[snapshot.range])}
              {daily.length > 1 && (
                <span dir="ltr">
                  {' '}
                  · {daily[0]!.date.slice(5)} – {daily.at(-1)!.date.slice(5)}
                </span>
              )}
            </div>
            <div className={styles.heroNumber}>
              {formatMegaTokens(summary.totalTokens)}
            </div>
            <div className={styles.heroSub}>
              {t('daemon.usage.tokensConsumed')}
            </div>
          </div>
          <div className={styles.heroActions}>
            {heroActions}
            <button
              type="button"
              className={styles.refresh}
              onClick={onRefresh}
              disabled={loading}
            >
              {t('daemon.refresh')}
            </button>
          </div>
        </header>
        {estimates}

        <UsageQuotaWindows windows={snapshot.quotaWindows} />

        <div className={styles.stats}>
          {showSessions && (
            <Stat label={t('daemon.usage.sessions')} value={summary.sessions} />
          )}
          <Stat label={t('daemon.usage.requests')} value={summary.requests} />
          {summary.toolCalls !== undefined && (
            <Stat label={t('daemon.usage.tools')} value={summary.toolCalls} />
          )}
          {hasChanges && (
            <Stat label={t('daemon.usage.changes')} value={changes} />
          )}
        </div>

        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {t('daemon.usage.breakdownTitle')}
          </h4>
          <div className={styles.breakdown}>
            <Metric
              accent="input"
              value={formatMegaTokens(summary.inputTokens)}
              label={t('daemon.usage.inputTokens')}
              hint={t('daemon.usage.inputHint')}
            />
            <Metric
              accent="output"
              value={formatMegaTokens(summary.outputTokens)}
              label={t('daemon.usage.outputTokens')}
              hint={t('daemon.usage.outputHint')}
            />
            <Metric
              accent="cache"
              value={
                summaryCacheUnknown
                  ? t('tokenUsage.unknown')
                  : formatCacheReadRate(summary.cacheReadRate)
              }
              label={t('daemon.usage.cacheRead')}
              hint={
                summaryCacheUnknown
                  ? (cacheUnavailableHint ?? resolvedCacheUnavailable)
                  : `${formatMegaTokens(summary.cachedTokens)} · ${t('daemon.usage.cacheHint')}`
              }
            />
          </div>
        </section>

        {snapshot.range === 'today' && snapshot.hourly && (
          <HourlyUsage key={snapshot.hourly.date} hourly={snapshot.hourly} />
        )}

        {!snapshot.date && timeline}

        {activeDimension ? (
          <section className={styles.section}>
            <div className={styles.dimensionHeader}>
              <div>
                <h4 className={styles.sectionTitle}>
                  {rangeWord}{' '}
                  {activeDimension.sectionTitle ??
                    t('daemon.usage.modelShareTitle')}
                </h4>
                {activeDimension.sectionSub && (
                  <div className={styles.sectionSub}>
                    {activeDimension.sectionSub}
                  </div>
                )}
              </div>
              <div
                className={styles.segmented}
                role="group"
                aria-label={
                  dimensionGroupLabel ?? t('daemon.usage.modelShareTitle')
                }
              >
                {dimensions!.map((dim) => (
                  <button
                    key={dim.id}
                    type="button"
                    className={styles.segment}
                    aria-pressed={dim.id === activeDimension.id}
                    onClick={() => setSelectedDimensionId(dim.id)}
                  >
                    {dim.label}
                  </button>
                ))}
              </div>
            </div>
            {activeDimension.rows.length > 0 ? (
              <div className={styles.modelList}>
                {activeDimension.rows.map((row, i) => (
                  <BreakdownRow
                    key={row.key}
                    rank={i + 1}
                    row={row}
                    color={RANK_COLORS[i % RANK_COLORS.length]!}
                    cacheUnavailableLabel={resolvedCacheUnavailable}
                  />
                ))}
              </div>
            ) : (
              <div className={styles.state}>
                {emptyDimensionLabel ?? t('daemon.usage.empty')}
              </div>
            )}
          </section>
        ) : (
          models.length > 0 && (
            <section className={styles.section}>
              <h4 className={styles.sectionTitle}>
                {rangeWord} {t('daemon.usage.modelShareTitle')}
              </h4>
              <div className={styles.sectionSub}>
                {t('daemon.usage.modelShareSub')}
              </div>
              <div className={styles.modelList}>
                {models.map((m, i) => (
                  <BreakdownRow
                    key={m.key}
                    rank={i + 1}
                    row={m}
                    color={RANK_COLORS[i % RANK_COLORS.length]!}
                    cacheUnavailableLabel={resolvedCacheUnavailable}
                  />
                ))}
              </div>
            </section>
          )
        )}

        {skills.length > 0 && (
          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>
              {rangeWord} {t('daemon.usage.skillTitle')}
            </h4>
            <div className={styles.sectionSub}>
              {t('daemon.usage.skillSub')}
            </div>
            <table className={styles.skillTable}>
              <thead>
                <tr>
                  <th>{t('daemon.usage.skillName')}</th>
                  <th className={styles.right}>
                    {t('daemon.usage.skillCount')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {skills.map((s) => (
                  <tr key={s.name}>
                    <td>{s.name}</td>
                    <td className={styles.right}>{s.count.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {snapshot.date && timeline}

        {daily.length > 1 && (
          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>
              {rangeWord} {t('daemon.usage.dailyTokensTitle')}
            </h4>
            <div className={styles.sectionSub}>
              {t('daemon.usage.dailyTokensSub')}
            </div>
            <SvgLineChart
              series={[
                {
                  label: t('daemon.usage.tokensConsumed'),
                  values: daily.map((d) => d.tokens),
                  color: 'var(--agent-blue-400)',
                },
              ]}
              timestamps={daily.map((d) => dayMs(d.date))}
              format={formatMegaTokens}
              formatTime={(ms) => shortDayMs(ms, language)}
              ariaLabel={t('daemon.usage.dailyTokensTitle')}
              peakLabel={t('daemon.charts.peak')}
            />
          </section>
        )}

        {showSessions && daily.length > 1 && (
          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>
              {rangeWord} {t('daemon.usage.dailySessionsTitle')}
            </h4>
            <div className={styles.sectionSub}>
              {t('daemon.usage.dailySessionsSub')}
            </div>
            <MiniBars
              points={daily.map((d) => ({ label: d.date, value: d.sessions }))}
              format={(n) => n.toLocaleString()}
              locale={language}
            />
          </section>
        )}
      </div>
    </div>
  );
}
