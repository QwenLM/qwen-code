/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  useUsageDashboard,
  type DaemonUsageRange,
  type DaemonUsageModelShare,
  type UsageDashboardProgress,
} from '@qwen-code/web-shell/daemon-react-sdk';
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
import {
  usageDashboardMessages,
  type UsageDashboardMessages,
} from './usage-dashboard-messages';
import { UsageErrorsView } from './UsageErrorsView';
import { UsageQuotaWindows } from './UsageQuotaWindows';
import { dayMs, shiftDay, shortDay, shortDayMs } from './usage-dashboard-dates';
import { usageErrorsMessages } from './usage-errors-messages';
import errorStyles from './UsageErrorsView.module.css';
import styles from './UsageDashboardTab.module.css';

// The heatmap window as one semantic constant: the sub-label uses the month
// count directly, and the day count (for the day-bucketed API) is derived from
// it, so the label and the requested window can never drift.
const HEATMAP_MONTHS = 12;
// 30.44 = average days per month, so 12 months ≈ 365 days.
export const USAGE_DASHBOARD_HEATMAP_DAYS = Math.round(HEATMAP_MONTHS * 30.44);

// The summary-period toggle (mockup: Today / 7D / 30D). `week`/`month` map to
// core's trailing 7/30-day windows.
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
const RANGES: readonly DaemonUsageRange[] = ['today', 'week', 'month'];
const PERIOD_LABEL_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.period7d',
  month: 'daemon.usage.period30d',
};
const HERO_LABEL_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.rangeWeek',
  month: 'daemon.usage.rangeMonth',
};
// Short window word prefixed to the model/skill/chart section titles (mockup:
// "7 DAYS MODEL SHARE"). Uppercased by CSS.
const RANGE_WORD_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.rangeWordToday',
  week: 'daemon.usage.rangeWordWeek',
  month: 'daemon.usage.rangeWordMonth',
};
// Fixed categorical palette for the model rows (rank badge + bar + share%).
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

function ModelRow({
  rank,
  model,
  color,
}: {
  rank: number;
  model: DaemonUsageModelShare;
  color: string;
}) {
  const { t } = useI18n();
  const sharePct = Math.max(0, Math.min(100, model.share * 100));
  const cachePct = clampCacheReadRate(model.cacheReadRate) * 100;
  return (
    <div className={styles.modelRow}>
      <div className={styles.modelHead}>
        <span className={styles.modelRank} style={{ color }}>
          {String(rank).padStart(2, '0')}
        </span>
        <div className={styles.modelMeta}>
          <div className={styles.modelName}>{model.model}</div>
          <div className={styles.modelSub}>
            {t('daemon.usage.modelMeta', {
              tokens: formatMegaTokens(model.totalTokens),
              cache: cacheReadPercent(model.cacheReadRate),
            })}
          </div>
        </div>
        <span className={styles.modelShare} style={{ color }}>
          {Math.round(sharePct)}%
        </span>
      </div>
      {/* Bar width = token share; the light-green overlay from the left marks
          the cache-read fraction of this model's own tokens. */}
      <div className={styles.modelTrack}>
        <div
          className={styles.modelFill}
          style={{ width: `${sharePct}%`, background: color }}
        >
          <div
            className={styles.modelFillCache}
            style={{ width: `${cachePct}%` }}
          />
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
  progress: UsageDashboardProgress | undefined,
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
  progress?: UsageDashboardProgress;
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
 * Daemon Status "统计 / Usage" tab: a Today/7D/30D period toggle over the
 * selected range's totals + breakdown, a ~12-month token heatmap, and — below
 * it — per-model token share, skill-call counts, and daily token/session
 * charts for the range. Mounts only when the tab is active, so the aggregate
 * loads on demand; the daemon caches it per range.
 */
export function UsageDashboardTab() {
  const { t, language, isRtl } = useI18n();
  const labels = usageDashboardMessages[language] ?? usageDashboardMessages.en;
  const errorMessages = usageErrorsMessages[language];
  const [view, setView] = useState<UsageView>('overview');
  const [range, setRange] = useState<DaemonUsageRange>('today');
  const [date, setDate] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [lastToday, setLastToday] = useState<string>();
  const toolbar = useRef<HTMLDivElement>(null);
  const viewTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const queryKey = `${range}:${date ?? ''}`;
  const { dashboard, loading, error, reload, progress } = useUsageDashboard({
    range,
    date,
    heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS,
    autoLoad: true,
  });
  const elapsedSec = useLoadingElapsedSeconds(
    loading,
    progress?.elapsedMs,
    queryKey,
  );
  const delayedInlineLoading = useDelayedFlag(
    loading && Boolean(dashboard),
    INLINE_PROGRESS_DELAY_MS,
    queryKey,
  );
  const showInlineProgress =
    loading && (delayedInlineLoading || progress !== undefined);

  // WAI-ARIA tabs keyboard support: roving tabindex + Arrow/Home/End moving
  // focus and selection across the Overview | Errors tablist.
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

  // Keep the daemon's calendar available while the next query loads or fails.
  const today = dashboard ? dashboard.recentDaily?.at(-1)?.date : lastToday;
  if (today !== lastToday) setLastToday(today);
  const yesterday = today && shiftDay(today, -1);
  const current = date === 'yesterday' ? yesterday : (date ?? today);
  const earliest = today && shiftDay(today, -365);
  const failedCount = dashboard?.errors?.totalFailed ?? 0;
  const errorsSupported = dashboard?.errors !== undefined;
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

  function selectDay(day: string) {
    setDate(day);
    setRange('today');
  }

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
      {today && current && yesterday && (
        <div className={styles.dayControls}>
          <button
            type="button"
            className={styles.refresh}
            aria-pressed={current === yesterday}
            onClick={() =>
              date === 'yesterday'
                ? void reload({ refresh: false })
                : selectDay('yesterday')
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
              selectDay(date ? shiftDay(current, -1) : 'yesterday')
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
                selectDay(currentTarget.value);
              }
            }}
          />
          <button
            type="button"
            className={styles.refresh}
            aria-label={labels.nextDay}
            disabled={current === today}
            onClick={() => selectDay(shiftDay(current, 1))}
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
              setDate(undefined);
              setRange(r);
            }}
          >
            {t(PERIOD_LABEL_KEY[r])}
          </button>
        ))}
      </div>
    </div>
  );

  if (!dashboard || error) {
    return (
      <div className={styles.usage}>
        {periodToggle}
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
              onClick={() => void reload({ refresh: false })}
              disabled={loading}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : (
          <div className={styles.state}>{t('daemon.usage.empty')}</div>
        )}
      </div>
    );
  }

  const { summary, models, skills, daily, heatmap, heatmapDays } = dashboard;
  const changes = summary.linesAdded + summary.linesRemoved;
  const hasHeatmap = summary.totalTokens > 0 || Object.keys(heatmap).length > 0;
  const rangeWord = dashboard.date ?? t(RANGE_WORD_KEY[dashboard.range]);
  const rows = dashboard.recentDaily?.slice(expanded ? -30 : -7).reverse();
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
      <div className={styles.dayRow}>
        <span>{labels.date}</span>
        <span>{t('daemon.usage.dailyTokensTitle')}</span>
        <span>{t('daemon.usage.sessions')}</span>
        <span>{labels.cache}</span>
      </div>
      {rows.map((row) => {
        const cache = heatmap[row.date]?.cacheReadRate;
        return (
          <button
            key={row.date}
            type="button"
            className={styles.dayRow}
            aria-pressed={
              dashboard.range === 'today' &&
              row.date === (dashboard.date ?? today)
            }
            onClick={() => {
              selectDay(row.date);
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
            <span>{row.sessions.toLocaleString()}</span>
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
          {t('daemon.usage.heatmapSub', { months: HEATMAP_MONTHS })}
        </div>
        {hasHeatmap ? (
          <TokenHeatmap heatmap={heatmap} days={heatmapDays} />
        ) : (
          <div className={styles.state}>{t('daemon.usage.empty')}</div>
        )}
      </section>
    </>
  );

  if (activeView === 'errors') {
    const errorsRangeLabel = (
      <>
        {dashboard.date ?? t(HERO_LABEL_KEY[dashboard.range])}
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
          <UsageErrorsView
            errors={dashboard.errors}
            quotaWindows={dashboard.quotaWindows}
            totalRequestsFallback={summary.requests}
            rangeLabel={errorsRangeLabel}
            onRefresh={() => void reload()}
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
            {/* Label the window the numbers actually cover (server echo), so it
              stays consistent with the totals during an in-flight switch. */}
            <div className={styles.heroLabel}>
              {dashboard.date ?? t(HERO_LABEL_KEY[dashboard.range])}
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
          <button
            type="button"
            className={styles.refresh}
            onClick={() => void reload()}
            disabled={loading}
          >
            {t('daemon.refresh')}
          </button>
        </header>

        <UsageQuotaWindows windows={dashboard.quotaWindows} />

        <div className={styles.stats}>
          <Stat label={t('daemon.usage.sessions')} value={summary.sessions} />
          <Stat label={t('daemon.usage.requests')} value={summary.requests} />
          <Stat label={t('daemon.usage.tools')} value={summary.toolCalls} />
          <Stat label={t('daemon.usage.changes')} value={changes} />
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
              value={formatCacheReadRate(summary.cacheReadRate)}
              label={t('daemon.usage.cacheRead')}
              hint={`${formatMegaTokens(summary.cachedTokens)} · ${t('daemon.usage.cacheHint')}`}
            />
          </div>
        </section>

        {dashboard.range === 'today' && dashboard.hourly && (
          <HourlyUsage key={dashboard.hourly.date} hourly={dashboard.hourly} />
        )}

        {!dashboard.date && timeline}

        {models.length > 0 && (
          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>
              {rangeWord} {t('daemon.usage.modelShareTitle')}
            </h4>
            <div className={styles.sectionSub}>
              {t('daemon.usage.modelShareSub')}
            </div>
            <div className={styles.modelList}>
              {models.map((m, i) => (
                <ModelRow
                  key={m.model}
                  rank={i + 1}
                  model={m}
                  color={RANK_COLORS[i % RANK_COLORS.length]!}
                />
              ))}
            </div>
          </section>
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

        {dashboard.date && timeline}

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

        {daily.length > 1 && (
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
