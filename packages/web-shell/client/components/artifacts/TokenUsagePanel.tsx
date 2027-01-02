import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { formatDuration } from '../messages/StatsMessage';
import {
  localizeAgentTypeName,
  localizeToolDisplayName,
} from '../messages/toolFormatting';
import styles from './TokenUsagePanel.module.css';
import { UsageHistory } from './UsageHistory';
import { UsageSection as Section } from './UsageSection';
import { UsageTimeline } from './UsageTimeline';
import { SpeedSpread, TokenUsageTrend } from './TokenUsageTrend';
import { sampleSpeed, type TrendSeries } from './usageTrend';
import {
  formatCompact,
  formatOutputSpeedTooltip,
  formatSpeed,
  inputTokens,
  outputSpeed,
  outputTokens,
  resolvePrimaryOutputSpeed,
  summarizeSessionUsage,
  totalTokens,
  type SessionUsageModelMetrics,
  type SessionUsagePanelSnapshot,
  type SessionUsageTokens,
  type UsageStatsReader,
} from './tokenUsageTotals';

const POLL_INTERVAL_MS = 2_000;
/** Distinct series colors; later models share a neutral color. */
const MODEL_COLOR_COUNT = 6;
/** Time rows shown before "show more". */
const TIME_ROW_LIMIT = 5;
const NESTED_RUN_TOOLS = new Set([
  'agent',
  'task',
  'workflow',
  'advisor',
  'exec',
]);

interface TokenUsagePanelProps {
  sessionActions?: UsageStatsReader;
  sessionId?: string;
  /** Active model ID in the session; aligns hero speed with ComposerUsageStats. */
  currentModel?: string;
  /** Read cadence while visible; Managed backends poll slower than daemon. */
  pollIntervalMs?: number;
  /** False while a keep-alive host hides this tab; pauses polling until reactivated. */
  active?: boolean;
  /** Optional footer rendered inside the panel container (e.g. Managed dogfooding diagnostics). */
  footer?: ReactNode;
}

interface ModelEntry {
  key: string;
  label: string;
  metrics: SessionUsageModelMetrics;
  /** Color slot by first use, so a model keeps its color as ranks change. */
  color: string;
}

type TokenCounts = SessionUsageTokens;

function flattenModels(
  models: Readonly<Record<string, SessionUsageModelMetrics>>,
): ModelEntry[] {
  // The daemon serializes models in first-request order.
  return Object.entries(models)
    .filter(([, m]) => m.api.totalRequests > 0)
    .map(([key, metrics], index) => ({
      key,
      label: metrics.label ?? key,
      metrics,
      color: index < MODEL_COLOR_COUNT ? String(index) : 'other',
    }))
    .sort(
      (a, b) => totalTokens(b.metrics.tokens) - totalTokens(a.metrics.tokens),
    );
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

function percentOf(part: number, whole: number): number {
  return whole > 0 ? (part / whole) * 100 : 0;
}

interface RequestOutcome {
  requests: number;
  failed: number;
}

function successRate({ requests, failed }: RequestOutcome): number {
  return requests > 0 ? ((requests - failed) / requests) * 100 : 100;
}

function formatRate(rate: number): string {
  return rate === 100 ? '100%' : `${Math.min(rate, 99.9).toFixed(1)}%`;
}

type OutcomeLevel = 'ok' | 'warning' | 'error';

function outcomeLevel(rate: number): OutcomeLevel {
  if (rate === 100) return 'ok';
  return rate >= 90 ? 'warning' : 'error';
}

const OUTCOME_ICONS = {
  ok: CircleCheckIcon,
  warning: TriangleAlertIcon,
  error: CircleAlertIcon,
} as const;

export function TokenUsagePanel({
  sessionActions,
  sessionId,
  currentModel,
  pollIntervalMs = POLL_INTERVAL_MS,
  active = true,
  footer,
}: TokenUsagePanelProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<SessionUsagePanelSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionMismatch, setSessionMismatch] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number>(0);
  const refreshInFlightRef = useRef(false);
  const pollingPausedRef = useRef(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(
    (manual = false) => {
      if (
        !sessionActions ||
        refreshInFlightRef.current ||
        (!manual && pollingPausedRef.current)
      )
        return;
      if (manual) pollingPausedRef.current = false;
      refreshInFlightRef.current = true;
      sessionActions
        .getStats()
        .then((snapshot) => {
          if (!mountedRef.current) return;
          if (sessionId && snapshot.sessionId !== sessionId) {
            setStatus(null);
            setSessionMismatch(true);
            setError(null);
            return;
          }
          setSessionMismatch(false);
          setStatus(snapshot);
          setLastUpdated(Date.now());
          setError(null);
          if (snapshot.unavailable) {
            pollingPausedRef.current = true;
          }
        })
        .catch((loadError: unknown) => {
          if (!mountedRef.current) return;
          if (isTransientSessionReadError(loadError)) {
            setError(null);
            return;
          }
          pollingPausedRef.current = true;
          setError(
            loadError instanceof Error
              ? loadError.message
              : t('tokenUsage.loadError'),
          );
        })
        .finally(() => {
          refreshInFlightRef.current = false;
        });
    },
    [sessionActions, sessionId, t],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (!sessionActions) {
      return () => {
        mountedRef.current = false;
      };
    }
    pollingPausedRef.current = false;
    setSessionMismatch(false);
    if (!active) {
      return () => {
        mountedRef.current = false;
      };
    }
    refresh();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, pollIntervalMs);
    return () => {
      mountedRef.current = false;
      window.clearInterval(interval);
    };
  }, [refresh, sessionActions, pollIntervalMs, active]);

  return (
    <div className={styles.panel} data-testid="token-usage-panel">
      {error ? (
        <div className={styles.error} role="alert">
          <span>{error}</span>
          <button
            type="button"
            className={styles.retryButton}
            onClick={() => refresh(true)}
          >
            {t('tokenUsage.retry')}
          </button>
        </div>
      ) : !sessionActions || sessionMismatch ? (
        <div className={styles.empty}>{t('tokenUsage.unavailable')}</div>
      ) : status === null ? (
        <div className={styles.empty}>{t('common.loading')}</div>
      ) : status.unavailable ? (
        <>
          {status.promptCount > 0 && (
            <div className={styles.heroMeta}>
              <span className={styles.metaText}>
                {t('tokenUsage.bar.turns', { count: status.promptCount })}
              </span>
            </div>
          )}
          <div className={styles.empty}>{t('tokenUsage.unavailable')}</div>
        </>
      ) : (
        <TokenUsageBody
          status={status}
          currentModel={currentModel}
          lastUpdated={lastUpdated}
          onRefresh={() => refresh(true)}
        />
      )}
      {footer}
    </div>
  );
}

interface TimeRow {
  key: string;
  /** Model color slot; undefined for a tool. */
  color?: string;
  name: string;
  title: string;
  caption: ReactNode;
  durationMs: number;
  detail?: ReactNode;
}

interface TimeBreakdown {
  apiMs: number;
  toolMs: number;
  rows: TimeRow[];
  excludedTools: Array<{
    row: TimeRow;
    overlapMs: number;
    unallocatedMs: number;
  }>;
  hasOverlap: boolean;
  hasUnallocated: boolean;
  legacyToolMs: number;
  /** The backend reports no tool time; only API time is known. */
  toolsUnavailable: boolean;
  toolTimingScope?: SessionUsagePanelSnapshot['toolTimingScope'];
  toolTimingPartial: boolean;
}

function TokenUsageBody({
  status,
  currentModel,
  lastUpdated,
  onRefresh,
}: {
  status: SessionUsagePanelSnapshot;
  currentModel?: string;
  lastUpdated: number;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const entries = flattenModels(status.models);
  const totals = summarizeSessionUsage(status);
  const time = useTimeBreakdown(status, entries);
  const timeline = (
    <UsageTimeline
      key={status.sessionId}
      status={status}
      fallback={
        entries.length ? null : (
          <div className={styles.empty}>{t('tokenUsage.noData')}</div>
        )
      }
    />
  );
  const turnsMeta =
    status.promptCount > 0 ? (
      <span className={styles.metaText}>
        {t('tokenUsage.bar.turns', { count: status.promptCount })}
      </span>
    ) : null;
  const heroMeta = (
    <div className={styles.heroMeta}>
      {turnsMeta}
      <button
        type="button"
        className={styles.refreshButton}
        aria-label={t('tokenUsage.refresh')}
        title={t('tokenUsage.refresh')}
        onClick={onRefresh}
      >
        <RefreshCwIcon size={14} aria-hidden="true" />
      </button>
      {lastUpdated > 0 && (
        <span className={styles.metaText}>
          {t('tokenUsage.updatedAt', {
            time: new Date(lastUpdated).toLocaleTimeString(),
          })}
        </span>
      )}
    </div>
  );
  if (!entries.length) {
    return (
      <div key="boards" className={styles.boardsSingle}>
        <div key="secondary" className={styles.secondaryColumn}>
          {turnsMeta && <div className={styles.heroMeta}>{turnsMeta}</div>}
          {timeline}
        </div>
      </div>
    );
  }
  const { generation } = totals;
  const speedReading = resolvePrimaryOutputSpeed(status, totals, currentModel);
  const speed = speedReading?.speed;
  const formatRate =
    speedReading?.isRecent || speedReading?.modelLabel
      ? formatSpeed
      : (rate: number) => rate.toFixed(1);
  const speedTitle = formatOutputSpeedTooltip(speedReading, formatRate, t);
  const firstTokenMs =
    speedReading?.firstTokenMs ??
    (generation.timedRequests > 0
      ? generation.totalTtftMs / generation.timedRequests
      : undefined);
  const sessionCacheUnknown =
    status.cacheHitUnknown === true ||
    (totals.hasUnknownCacheBucket &&
      (totals.cachedKnownPrompt === 0 ||
        totals.cachedKnownPrompt < totals.prompt));
  const figures: Array<{
    label: string;
    value: string;
    wide?: true;
    title?: string;
  }> = [
    {
      label: t('tokenUsage.total'),
      value: formatCompact(totals.total),
      wide: true,
    },
    {
      label: t('tokenUsage.cacheHit'),
      value: sessionCacheUnknown
        ? t('tokenUsage.unknown')
        : `${percentOf(Math.min(totals.cached, totals.cachedKnownPrompt), totals.cachedKnownPrompt).toFixed(1)}%`,
    },
    {
      label: t(
        time.toolsUnavailable
          ? 'tokenUsage.apiTimeOnly'
          : time.hasUnallocated
            ? 'tokenUsage.attributedTime'
            : 'tokenUsage.totalTime',
      ),
      value: formatDuration(time.apiMs + time.toolMs),
    },
    ...(speed !== undefined
      ? [
          {
            label: t('tokenUsage.outputSpeed'),
            value: t('tokenUsage.tokensPerSecond', { rate: formatRate(speed) }),
            ...(speedTitle ? { title: speedTitle } : {}),
          },
        ]
      : []),
    ...(firstTokenMs !== undefined
      ? [
          {
            label: t('tokenUsage.firstToken'),
            value: formatDuration(firstTokenMs),
          },
        ]
      : []),
  ];

  return (
    <div key="boards" className={styles.boards}>
      <div key="primary" className={styles.primaryColumn}>
        {heroMeta}
        <dl className={styles.hero} data-testid="token-usage-hero">
          {figures.map(({ label, value, wide, title }) => (
            <div
              key={label}
              data-wide={wide}
              title={title}
              role={title ? 'group' : undefined}
              tabIndex={title ? 0 : undefined}
              aria-label={title ? `${label}: ${value}. ${title}` : undefined}
            >
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <TrendSection
          sessionId={status.sessionId}
          entries={entries}
          legacySpeed={totals.legacySpeed}
          truncated={status.timingSamplesTruncated === true}
          windowSize={status.timingWindowSize ?? 0}
          countFromSamples={status.trendUsesSampleCount === true}
        />
        <TokenSection status={status} entries={entries} totals={totals} />
      </div>
      <div key="secondary" className={styles.secondaryColumn}>
        <UsageHistory key={`history:${status.sessionId}`} status={status} />
        <TimeSection time={time} />
        {timeline}
        <PerformanceSection entries={entries} totals={totals} />
        <ToolSection status={status} />
      </div>
    </div>
  );
}

const OPAQUE_HEX_TOOL_KEY_RE = /^[0-9a-f]{64}(?:#\d+)?$/i;

function toolRowTitle(name: string, label?: string): string {
  return OPAQUE_HEX_TOOL_KEY_RE.test(name) ? (label ?? name) : name;
}

function useTimeBreakdown(
  status: SessionUsagePanelSnapshot,
  entries: ModelEntry[],
): TimeBreakdown {
  const { t } = useI18n();
  const apiRows: TimeRow[] = entries.map((entry) => ({
    key: `model:${entry.key}`,
    color: entry.color,
    name: entry.label,
    title: entry.key,
    caption: t('tokenUsage.apiRequests', {
      count: formatCount(entry.metrics.api.totalRequests),
    }),
    durationMs: entry.metrics.api.totalLatencyMs,
  }));
  const byName = status.tools?.byName;
  const toolRows: TimeRow[] = [];
  const excludedTools: TimeBreakdown['excludedTools'] = [];
  const legacyToolMs = status.tools
    ? byName
      ? 0
      : status.tools.totalDurationMs
    : 0;
  let hasOverlap = false;
  let hasUnallocated = legacyToolMs > 0;
  for (const [name, tool] of Object.entries(byName ?? {})) {
    if (tool.count <= 0) continue;
    const wrapper = NESTED_RUN_TOOLS.has(name);
    const overlap = tool.timing?.overlapMs ?? 0;
    const useAttributedTiming =
      wrapper ||
      (status.toolTimingScope === 'execution_only' &&
        tool.timing !== undefined);
    const attributed = useAttributedTiming
      ? (tool.timing?.attributedMs ?? 0)
      : tool.durationMs - overlap;
    const unallocated = Math.max(0, tool.durationMs - attributed - overlap);
    const excluded = overlap > 0 || unallocated > 0;
    const displayTarget = tool.label ?? name;
    const row: TimeRow = {
      key: `tool:${name}`,
      name: localizeToolDisplayName(displayTarget, t),
      title: toolRowTitle(name, tool.label),
      caption: (
        <>
          {t('tokenUsage.calls', { count: formatCount(tool.count) })}
          {tool.fail > 0 && (
            <span className={styles.unsuccessfulCount}>
              {' · '}
              {t('tokenUsage.unsuccessfulCount', {
                count: formatCount(tool.fail),
              })}
            </span>
          )}
        </>
      ),
      durationMs: attributed,
      detail: t(
        excluded ? 'tokenUsage.fullToolDetail' : 'tokenUsage.toolDetail',
        {
          name: displayTarget,
          duration: formatDuration(tool.durationMs / tool.count),
          success: formatCount(tool.success),
          count: formatCount(tool.count),
        },
      ),
    };
    if (attributed > 0 || !excluded) {
      toolRows.push(row);
    }
    if (excluded) {
      excludedTools.push({
        row,
        overlapMs: overlap,
        unallocatedMs: unallocated,
      });
      hasOverlap ||= overlap > 0;
      hasUnallocated ||= unallocated > 0;
    }
  }
  return {
    apiMs: apiRows.reduce((sum, row) => sum + row.durationMs, 0),
    toolMs: toolRows.reduce((sum, row) => sum + row.durationMs, 0),
    rows: [...apiRows, ...toolRows].sort((a, b) => b.durationMs - a.durationMs),
    excludedTools,
    hasOverlap,
    hasUnallocated,
    legacyToolMs,
    toolsUnavailable: status.tools === undefined,
    toolTimingScope: status.toolTimingScope,
    toolTimingPartial: status.toolTimingPartial === true,
  };
}

/** Success rate, or `detail` in its place, behind a status icon. */
function SuccessRateValue({
  outcome,
  detail,
}: {
  outcome: RequestOutcome;
  detail?: string;
}) {
  const { t } = useI18n();
  const rate = successRate(outcome);
  const level = outcomeLevel(rate);
  const Icon = OUTCOME_ICONS[level];
  return (
    <span
      className={styles.outcome}
      data-level={level}
      title={t('tokenUsage.successDetail', {
        failed: formatCount(outcome.failed),
        requests: formatCount(outcome.requests),
      })}
    >
      <Icon size={12} aria-hidden="true" />
      {detail ?? formatRate(rate)}
    </span>
  );
}

/** A bar of parts that add up to a whole. */
function CompositionBar({
  label,
  parts,
}: {
  label: string;
  parts: Array<{ key: string; share: number; kind: string }>;
}) {
  return (
    <span className={styles.composition} role="img" aria-label={label}>
      {parts.map((part) =>
        part.share > 0 ? (
          <span
            key={part.key}
            className={styles.compositionPart}
            data-kind={part.kind}
            style={{ flexGrow: part.share }}
          />
        ) : null,
      )}
    </span>
  );
}

function UsageRow({
  color,
  name,
  title,
  caption,
  value,
  share,
  detail,
  ...data
}: {
  color?: string;
  name: string;
  title: string;
  caption?: ReactNode;
  value: string;
  share: number;
  detail?: ReactNode;
  'data-source-id'?: string;
  'data-main-agent'?: true;
}) {
  const head = (
    <>
      <span className={styles.rowSwatch} aria-hidden="true" />
      <span className={styles.rowName}>
        <span className={styles.rowLabel} title={name}>
          {name}
        </span>
        {caption && <span className={styles.rowCaption}>{caption}</span>}
      </span>
      <span className={styles.rowValue}>{value}</span>
      <span className={styles.rowShare}>{share.toFixed(1)}%</span>
      <span className={styles.rowBar} aria-hidden="true">
        <span style={{ width: `${Math.min(share, 100)}%` }} />
      </span>
    </>
  );
  const shared = {
    className: styles.row,
    'data-share-color': color,
    'data-tool': color === undefined ? true : undefined,
    title,
    ...data,
  };
  return detail ? (
    <details {...shared}>
      <summary className={styles.rowHead}>{head}</summary>
      <div className={styles.rowDetail}>{detail}</div>
    </details>
  ) : (
    <div {...shared}>
      <div className={styles.rowHead}>{head}</div>
    </div>
  );
}

function TokenSection({
  status,
  entries,
  totals,
}: {
  status: SessionUsagePanelSnapshot;
  entries: ModelEntry[];
  totals: ReturnType<typeof summarizeSessionUsage>;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<'models' | 'agents'>('models');
  const grandTotal = totals.total;
  const allCacheUnknown =
    status.cacheHitUnknown === true ||
    (totals.hasUnknownCacheBucket && totals.cachedKnownPrompt === 0);
  const cached = allCacheUnknown
    ? 0
    : Math.min(totals.cached, totals.cachedKnownPrompt);
  const uncached = allCacheUnknown
    ? 0
    : Math.max(0, totals.cachedKnownPrompt - cached);
  const unknownInput = allCacheUnknown
    ? totals.prompt
    : Math.max(0, totals.prompt - totals.cachedKnownPrompt);
  const partialCacheUnknown = !allCacheUnknown && unknownInput > 0;
  const cacheRate = percentOf(cached, totals.cachedKnownPrompt).toFixed(1);
  const showAgents = view === 'agents' && status.sources !== undefined;

  return (
    <Section
      id="tokens"
      title={t('tokenUsage.tokens')}
      summary={
        <CompositionBar
          label={
            allCacheUnknown
              ? t('tokenUsage.tokenCompositionNoCache', {
                  input: formatCompact(totals.prompt),
                  output: formatCompact(totals.output),
                })
              : partialCacheUnknown
                ? t('tokenUsage.tokenCompositionPartialCache', {
                    input: formatCompact(totals.prompt),
                    cached: formatCompact(cached),
                    measured: formatCompact(totals.cachedKnownPrompt),
                    percent: cacheRate,
                    unknown: formatCompact(unknownInput),
                    output: formatCompact(totals.output),
                  })
                : t('tokenUsage.tokenComposition', {
                    input: formatCompact(totals.prompt),
                    percent: cacheRate,
                    output: formatCompact(totals.output),
                  })
          }
          parts={
            allCacheUnknown
              ? [
                  // Keep input proportional without fabricating a cached/uncached split.
                  { key: 'input', kind: 'input', share: totals.prompt },
                  { key: 'output', kind: 'output', share: totals.output },
                ]
              : [
                  { key: 'cached', kind: 'cached', share: cached },
                  { key: 'uncached', kind: 'uncached', share: uncached },
                  ...(unknownInput > 0
                    ? [{ key: 'input', kind: 'input', share: unknownInput }]
                    : []),
                  { key: 'output', kind: 'output', share: totals.output },
                ]
          }
        />
      }
    >
      <div className={styles.bodyHeader}>
        <span className={styles.sectionAside}>
          {t('tokenUsage.inputTotal', {
            count: formatCompact(totals.prompt),
          })}
        </span>
        {status.sources !== undefined && (
          <div className={styles.viewToggle} role="group">
            {(['models', 'agents'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={view === value}
                onClick={() => setView(value)}
              >
                {t(
                  value === 'models'
                    ? 'tokenUsage.models'
                    : 'tokenUsage.agents',
                )}
              </button>
            ))}
          </div>
        )}
      </div>
      <ul className={styles.legend}>
        <li data-kind="cached">
          {allCacheUnknown
            ? `${t('tokenUsage.cached')}: ${t('tokenUsage.unknown')}`
            : partialCacheUnknown
              ? t('tokenUsage.cachedDetailMeasured', {
                  count: formatCompact(cached),
                  percent: cacheRate,
                  measured: formatCompact(totals.cachedKnownPrompt),
                })
              : t('tokenUsage.cachedDetail', {
                  count: formatCompact(cached),
                  percent: cacheRate,
                })}
        </li>
        {!allCacheUnknown && (
          <li data-kind="uncached">
            {t('tokenUsage.uncachedDetail', { count: formatCompact(uncached) })}
          </li>
        )}
        {partialCacheUnknown && (
          <li data-kind="input">
            {t('tokenUsage.unknownCacheInput', {
              count: formatCompact(unknownInput),
            })}
          </li>
        )}
        <li data-kind="output">
          {t('tokenUsage.outputDetail', {
            count: formatCompact(totals.output),
            thoughts: formatCompact(totals.thoughts),
          })}
        </li>
      </ul>
      <div className={styles.rows}>
        {showAgents ? (
          <AgentRows status={status} totals={totals} />
        ) : (
          entries.map((entry) => {
            const rowCacheUnknown =
              allCacheUnknown || entry.metrics.cacheHitUnknown === true;
            return (
              <UsageRow
                key={entry.key}
                color={entry.color}
                name={entry.label}
                title={entry.key}
                caption={
                  rowCacheUnknown
                    ? undefined
                    : t('tokenUsage.rowCacheRate', {
                        percent: percentOf(
                          entry.metrics.tokens.cached,
                          inputTokens(entry.metrics.tokens),
                        ).toFixed(1),
                      })
                }
                value={formatCompact(totalTokens(entry.metrics.tokens))}
                share={percentOf(totalTokens(entry.metrics.tokens), grandTotal)}
                detail={
                  <TokenDetails
                    tokens={entry.metrics.tokens}
                    cacheHitUnknown={rowCacheUnknown}
                  />
                }
              />
            );
          })
        )}
      </div>
    </Section>
  );
}

function AgentRows({
  status,
  totals,
}: {
  status: SessionUsagePanelSnapshot;
  totals: ReturnType<typeof summarizeSessionUsage>;
}) {
  const { t } = useI18n();
  const grandTotal = totals.total;
  // Keep legacy daemon responses correctly ordered when total is omitted.
  const subagentEntries = [...(status.sources ?? [])].sort(
    (a, b) => totalTokens(b.tokens) - totalTokens(a.tokens),
  );
  const mainRemainder = subagentEntries.reduce(
    (remaining, { tokens }) => ({
      prompt: Math.max(0, remaining.prompt - inputTokens(tokens)),
      total: Math.max(0, remaining.total - totalTokens(tokens)),
      cached: Math.max(0, remaining.cached - tokens.cached),
      thoughts: Math.max(0, remaining.thoughts - tokens.thoughts),
    }),
    {
      prompt: totals.prompt,
      total: grandTotal,
      cached: totals.cached,
      thoughts: totals.thoughts,
    },
  );
  const mainInput = Math.min(mainRemainder.prompt, mainRemainder.total);
  const mainOutput = mainRemainder.total - mainInput;
  const mainTokens = {
    prompt: mainInput,
    // Normalized output keeps the legacy fallback from adding reasoning again.
    candidates: mainOutput,
    total: mainRemainder.total,
    cached: Math.min(mainRemainder.cached, mainInput),
    thoughts: Math.min(mainRemainder.thoughts, mainOutput),
  };
  const mainName = t('tokenUsage.mainAgent');
  return (
    <>
      <UsageRow
        color="agent"
        name={mainName}
        title={mainName}
        value={formatCompact(totalTokens(mainTokens))}
        share={percentOf(totalTokens(mainTokens), grandTotal)}
        detail={<TokenDetails tokens={mainTokens} />}
        data-main-agent
      />
      {subagentEntries.map((source) => {
        const typeName = source.type
          ? localizeAgentTypeName(source.type, t)
          : '';
        return (
          <UsageRow
            key={source.id}
            color="agent"
            name={source.name}
            title={source.id}
            caption={
              typeName && typeName.toLowerCase() !== source.name.toLowerCase()
                ? typeName
                : undefined
            }
            value={formatCompact(totalTokens(source.tokens))}
            share={percentOf(totalTokens(source.tokens), grandTotal)}
            detail={<TokenDetails tokens={source.tokens} />}
            data-source-id={source.id}
          />
        );
      })}
    </>
  );
}

function TokenDetails({
  tokens,
  cacheHitUnknown = false,
}: {
  tokens: TokenCounts;
  cacheHitUnknown?: boolean;
}) {
  const { t } = useI18n();
  const input = inputTokens(tokens);
  const metrics = [
    {
      label: t('tokenUsage.input'),
      value: cacheHitUnknown
        ? formatCompact(input)
        : t('tokenUsage.inputWithCacheRate', {
            count: formatCompact(input),
            percent: percentOf(tokens.cached, input).toFixed(1),
          }),
    },
    {
      label: t('tokenUsage.cached'),
      value: cacheHitUnknown
        ? t('tokenUsage.unknown')
        : formatCompact(tokens.cached),
    },
    {
      label: t('tokenUsage.output'),
      value: formatCompact(outputTokens(tokens)),
    },
    { label: t('tokenUsage.thoughts'), value: formatCompact(tokens.thoughts) },
  ];
  return (
    <dl className={styles.tokenDetails}>
      {metrics.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TimeSection({ time }: { time: TimeBreakdown }) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const total = time.apiMs + time.toolMs;
  const hidden = time.rows.slice(TIME_ROW_LIMIT);
  const visible = showAll ? time.rows : time.rows.slice(0, TIME_ROW_LIMIT);
  const apiShare = percentOf(time.apiMs, total).toFixed(1);
  const toolShare = total > 0 ? (100 - Number(apiShare)).toFixed(1) : '0.0';
  const compositionLabel = time.toolsUnavailable
    ? `${t('tokenUsage.apiTimeOnly')} · ${formatDuration(time.apiMs)}`
    : t('tokenUsage.timeComposition', {
        api: apiShare,
        tools: toolShare,
      });
  return (
    <Section
      id="time"
      title={t('tokenUsage.time')}
      summary={
        // Without the bar the label is the board's only accessible summary,
        // so it must live outside the aria-hidden subtree.
        <span
          className={styles.timeComposition}
          role={time.toolsUnavailable ? 'img' : undefined}
          aria-label={time.toolsUnavailable ? compositionLabel : undefined}
        >
          <span className={styles.timeCompositionLabel} aria-hidden="true">
            {compositionLabel}
          </span>
          {!time.toolsUnavailable && (
            <CompositionBar
              label={compositionLabel}
              parts={[
                { key: 'api', kind: 'api', share: time.apiMs },
                { key: 'tools', kind: 'tools', share: time.toolMs },
              ]}
            />
          )}
        </span>
      }
    >
      <div className={styles.bodyHeader}>
        <span className={styles.sectionAside}>
          {time.toolsUnavailable
            ? compositionLabel
            : t(
                time.hasUnallocated
                  ? 'tokenUsage.attributedTimeTotal'
                  : 'tokenUsage.timeTotal',
                { duration: formatDuration(total) },
              )}
        </span>
      </div>
      {!time.toolsUnavailable && (
        <ul className={styles.legend}>
          <li data-kind="api">
            {t('tokenUsage.apiTime', {
              duration: formatDuration(time.apiMs),
              percent: apiShare,
            })}
          </li>
          <li data-kind="tools">
            {t('tokenUsage.toolTime', {
              duration: formatDuration(time.toolMs),
              percent: toolShare,
            })}
          </li>
        </ul>
      )}
      {time.toolsUnavailable && (
        <p
          className={styles.approvalNote}
          data-testid="token-usage-tool-time-unavailable"
        >
          {t('tokenUsage.toolTimeUnavailable')}
        </p>
      )}
      <div className={styles.rows}>
        {visible.map((row) => (
          <UsageRow
            key={row.key}
            color={row.color}
            name={row.name}
            title={row.title}
            caption={row.caption}
            value={formatDuration(row.durationMs)}
            share={percentOf(row.durationMs, total)}
            detail={row.detail}
          />
        ))}
      </div>
      {hidden.length > 0 && (
        <button
          type="button"
          className={styles.moreButton}
          aria-expanded={showAll}
          onClick={() => setShowAll((open) => !open)}
        >
          {showAll
            ? t('tokenUsage.showFewer')
            : t('tokenUsage.showMore', {
                count: hidden.length,
                duration: formatDuration(
                  hidden.reduce((acc, row) => acc + row.durationMs, 0),
                ),
              })}
        </button>
      )}
      {!time.toolsUnavailable && (
        <p
          className={styles.approvalNote}
          data-testid={
            time.toolTimingScope === 'execution_only'
              ? 'token-usage-tool-timing-scope'
              : undefined
          }
        >
          {t(
            time.toolTimingScope === 'execution_only'
              ? 'tokenUsage.executionOnlyTimeNote'
              : 'tokenUsage.approvalTimeNote',
          )}
        </p>
      )}
      {!time.toolsUnavailable && time.toolTimingPartial && (
        <p
          className={styles.approvalNote}
          data-testid="token-usage-tool-timing-partial"
        >
          {t('tokenUsage.toolTimingPartialNote')}
        </p>
      )}
      {(time.hasOverlap || time.hasUnallocated) && (
        <details
          className={styles.note}
          data-testid="token-usage-excluded-time"
        >
          <summary>{t('tokenUsage.excludedTime')}</summary>
          {time.hasOverlap && <p>{t('tokenUsage.overlapTimeNote')}</p>}
          {time.hasUnallocated && <p>{t('tokenUsage.unallocatedTimeNote')}</p>}
          {time.legacyToolMs > 0 && (
            <p>
              {t('tokenUsage.unallocatedTime', {
                duration: formatDuration(time.legacyToolMs),
              })}
            </p>
          )}
          {time.excludedTools.length > 0 && (
            <ul>
              {time.excludedTools.map(({ row, overlapMs, unallocatedMs }) => (
                <li key={row.key}>
                  <strong>{row.name}</strong>
                  {' · '}
                  {row.caption}
                  <div>{row.detail}</div>
                  {overlapMs > 0 && (
                    <div>
                      {t('tokenUsage.overlapTime', {
                        duration: formatDuration(overlapMs),
                      })}
                    </div>
                  )}
                  {unallocatedMs > 0 && (
                    <div>
                      {t('tokenUsage.unallocatedTime', {
                        duration: formatDuration(unallocatedMs),
                      })}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </Section>
  );
}

function PerformanceSection({
  entries,
  totals,
}: {
  entries: ModelEntry[];
  totals: ReturnType<typeof summarizeSessionUsage>;
}) {
  const { t } = useI18n();
  return (
    <Section
      id="performance"
      title={t('tokenUsage.performance')}
      summary={
        <>
          {t('tokenUsage.modelCount', { count: formatCount(entries.length) })}
          {' · '}
          <SuccessRateValue
            outcome={{ requests: totals.requests, failed: totals.failed }}
            detail={`${formatCount(totals.requests - totals.failed)}/${formatCount(totals.requests)}`}
          />
        </>
      }
    >
      <div className={styles.modelList}>
        {entries.map((entry) => (
          <ModelPerformance
            key={entry.key}
            entry={entry}
            legacySpeed={totals.legacySpeed}
          />
        ))}
      </div>
    </Section>
  );
}

/** Tools by how often they ran; the Time board ranks them by duration. */
function ToolSection({ status }: { status: SessionUsagePanelSnapshot }) {
  const { t } = useI18n();
  if (status.tools === undefined) return null;
  const { byName, totalCalls, totalFail } = status.tools;
  if (byName === undefined) return null;
  const tools = Object.entries(byName)
    .filter(([, tool]) => tool.count > 0)
    .sort((a, b) => b[1].count - a[1].count);
  return (
    <Section
      id="tools"
      title={t('tokenUsage.tools')}
      summary={
        <span className={styles.toolsSummary}>
          {t('tokenUsage.calls', { count: formatCount(totalCalls) })}
          {totalFail > 0 && (
            <span className={styles.unsuccessfulCount}>
              {' · '}
              {t('tokenUsage.unsuccessfulCount', {
                count: formatCount(totalFail),
              })}
            </span>
          )}
        </span>
      }
    >
      <div className={styles.rows}>
        {tools.map(([name, tool]) => (
          <UsageRow
            key={name}
            name={localizeToolDisplayName(tool.label ?? name, t)}
            title={toolRowTitle(name, tool.label)}
            caption={
              <span className={styles.toolsCaption}>
                {t('tokenUsage.toolAverage', {
                  duration: formatDuration(tool.durationMs / tool.count),
                })}
                {tool.fail > 0 && (
                  <span className={styles.unsuccessfulCount}>
                    {' · '}
                    {t('tokenUsage.unsuccessfulCount', {
                      count: formatCount(tool.fail),
                    })}
                  </span>
                )}
              </span>
            }
            value={t('tokenUsage.calls', { count: formatCount(tool.count) })}
            share={percentOf(tool.count, totalCalls)}
          />
        ))}
      </div>
    </Section>
  );
}

function TrendSection({
  sessionId,
  entries,
  legacySpeed,
  truncated = false,
  windowSize = 0,
  countFromSamples = false,
}: {
  sessionId: string;
  entries: ModelEntry[];
  legacySpeed: boolean;
  truncated?: boolean;
  windowSize?: number;
  countFromSamples?: boolean;
}) {
  const { t } = useI18n();
  const trendSeries: TrendSeries[] = entries
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      color: entry.color,
      samples: entry.metrics.timingSamples ?? [],
      legacySpeed: entry.metrics.generation
        ? entry.metrics.generation.totalOutputSpeedDurationMs === undefined
        : legacySpeed,
      // When the backend counts plotted samples separately from its broader
      // TTFT/error totals (Managed), omit Daemon's 200/50 retention-cap inputs
      // so Daemon-specific limit banners never misfire over Managed's window.
      timed: countFromSamples
        ? undefined
        : entry.metrics.generation?.timedRequests,
      errors: countFromSamples
        ? undefined
        : Math.max(
            entry.metrics.api.totalErrors,
            Object.values(entry.metrics.failures?.byKind ?? {}).reduce(
              (sum, count) => sum + count,
              0,
            ),
          ),
      failures: entry.metrics.failures?.recent ?? [],
    }))
    .filter(
      (s) => s.samples.length || s.failures.length || s.timed || s.errors,
    );
  if (!trendSeries.some((s) => s.samples.length || s.failures.length))
    return null;
  // One scale for every model's spread so their positions compare directly.
  const speedScaleMax = Math.max(
    0,
    ...trendSeries.flatMap((s) =>
      s.samples.map((sample) => sampleSpeed(sample, s.legacySpeed) ?? 0),
    ),
  );
  const requestCount = countFromSamples
    ? trendSeries.reduce((sum, series) => sum + series.samples.length, 0)
    : entries.reduce(
        (sum, { metrics }) =>
          sum +
          (metrics.generation?.timedRequests ??
            metrics.timingSamples?.length ??
            0),
        0,
      );
  return (
    <Section
      id="speed"
      lazy
      title={t('tokenUsage.speedDetails')}
      summary={
        <>
          {t('tokenUsage.timedRequests', {
            count: formatCount(requestCount),
          })}
          {truncated && (
            <>
              {' · '}
              {t('tokenUsage.trendWindow', { count: windowSize })}
            </>
          )}
        </>
      }
    >
      <TokenUsageTrend key={sessionId} series={trendSeries} />
      {trendSeries.map(
        (series) =>
          series.samples.length > 0 && (
            <div
              key={series.key}
              className={styles.spreadRow}
              data-share-color={series.color}
            >
              <span className={styles.rowSwatch} aria-hidden="true" />
              <span className={styles.rowLabel} title={series.key}>
                {series.legacySpeed
                  ? t('tokenUsage.generationSpeed')
                  : t('tokenUsage.effective')}{' '}
                · {series.label}
              </span>
              <SpeedSpread
                samples={series.samples}
                legacy={series.legacySpeed}
                scaleMax={speedScaleMax}
              />
            </div>
          ),
      )}
    </Section>
  );
}

function ModelPerformance({
  entry,
  legacySpeed,
}: {
  entry: ModelEntry;
  legacySpeed: boolean;
}) {
  const { t } = useI18n();
  const m = entry.metrics;
  const avgLatency =
    m.api.totalRequests > 0 ? m.api.totalLatencyMs / m.api.totalRequests : 0;
  const { generation } = m;
  const speed = outputSpeed(generation, legacySpeed);
  // Averaged over the same requests as TTFT so the two add up to their
  // latency; Avg latency also counts failed, internal and non-streamed
  // requests. An older daemon only sums the windows of its output speed.
  const generationTotal =
    generation?.totalTimedGenerationDurationMs ??
    generation?.totalGenerationDurationMs;
  const showGeneration =
    speed !== undefined ||
    (generationTotal !== undefined && generationTotal > 0);
  // Each average divides by its own population: TTFT by timedRequests, the
  // generation sum by the window count when the backend reports one.
  const windowCount =
    generation?.generationWindowCount ?? generation?.timedRequests ?? 0;
  const timing = generation
    ? {
        ttft:
          generation.timedRequests > 0
            ? generation.totalTtftMs / generation.timedRequests
            : undefined,
        generation:
          showGeneration && generationTotal !== undefined && windowCount > 0
            ? generationTotal / windowCount
            : undefined,
        speed,
      }
    : undefined;
  const stats: Array<{ label: string; value: string }> = [
    ...(timing?.speed !== undefined
      ? [
          {
            label: t('tokenUsage.outputSpeed'),
            value: t('tokenUsage.tokensPerSecond', {
              rate: timing.speed.toFixed(1),
            }),
          },
        ]
      : []),
    ...(timing?.ttft !== undefined
      ? [
          {
            label: t('tokenUsage.firstToken'),
            value: formatDuration(timing.ttft),
          },
        ]
      : []),
    ...(timing?.generation !== undefined
      ? [
          {
            label: t('tokenUsage.generation'),
            value: formatDuration(timing.generation),
          },
        ]
      : []),
    { label: t('tokenUsage.avgLatency'), value: formatDuration(avgLatency) },
  ];
  const outcome = { requests: m.api.totalRequests, failed: m.api.totalErrors };
  return (
    <div className={styles.modelCard} data-color={entry.color}>
      <div className={styles.modelHeader}>
        <span className={styles.rowSwatch} aria-hidden="true" />
        <span className={styles.modelName} title={entry.key}>
          {entry.label}
        </span>
        <SuccessRateValue
          outcome={outcome}
          detail={`${formatCount(outcome.requests - outcome.failed)}/${formatCount(outcome.requests)}`}
        />
      </div>
      <dl className={styles.modelStats}>
        {stats.map(({ label, value }) => (
          <div key={label}>
            <dt title={label}>{label}</dt>
            <dd title={value}>{value}</dd>
          </div>
        ))}
      </dl>
      {m.failures && Object.keys(m.failures.byKind).length > 0 && (
        <FailureKinds
          byKind={m.failures.byKind}
          truncated={m.failures.truncated === true}
        />
      )}
    </div>
  );
}

function FailureKinds({
  byKind,
  truncated,
}: {
  byKind: Record<string, number>;
  truncated?: boolean;
}) {
  const { t } = useI18n();
  const text = t('tokenUsage.failuresByKind', {
    kinds: Object.entries(byKind)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(
        ([kind, count]) =>
          `${truncated ? '≥' : ''}${kind} ×${formatCount(count)}`,
      )
      .join(' · '),
  });
  return (
    <div className={styles.failureKinds} title={text}>
      {text}
    </div>
  );
}
