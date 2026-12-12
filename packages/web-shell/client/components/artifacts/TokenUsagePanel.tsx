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
  ChevronRightIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import type {
  SessionUsageToolStats,
  SessionUsageModelMetrics,
  SessionUsageStatsDetailSnapshot,
} from './tokenUsageTypes';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { formatDuration } from '../messages/StatsMessage';
import {
  localizeAgentTypeName,
  localizeToolDisplayName,
} from '../messages/toolFormatting';
import styles from './TokenUsagePanel.module.css';
import {
  SpeedSpread,
  TokenUsageTrend,
  sampleSpeed,
  type TrendSeries,
} from './TokenUsageTrend';
import {
  formatCompact,
  inputTokens,
  outputSpeed,
  outputTokens,
  summarizeSessionUsage,
  totalTokens,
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
  sessionActions?: { getStats(): Promise<SessionUsageStatsDetailSnapshot> };
  sessionId?: string;
  loadStats?: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<SessionUsageStatsDetailSnapshot>;
  running?: boolean;
  refreshSignal?: string;
}

interface ModelEntry {
  key: string;
  label: string;
  metrics: SessionUsageModelMetrics;
  /** Color slot by first use, so a model keeps its color as ranks change. */
  color: string;
}

type TokenCounts = SessionUsageModelMetrics['tokens'];

function flattenModels(
  models: Record<string, SessionUsageModelMetrics>,
): ModelEntry[] {
  // The daemon serializes models in first-request order.
  return Object.entries(models)
    .filter(([, m]) => m.api.totalRequests > 0)
    .map(([key, metrics], index) => ({
      key,
      label: key,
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
  loadStats,
  running = !loadStats,
  refreshSignal,
}: TokenUsagePanelProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<SessionUsageStatsDetailSnapshot | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [sessionMismatch, setSessionMismatch] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number>(0);
  const request = useRef<AbortController | null>(null);
  const pollingPausedRef = useRef(false);
  const available = loadStats ? !!sessionId : !!sessionActions;
  // Streaming revisions can arrive faster than a read completes. Poll until idle.
  const revision = running ? undefined : refreshSignal;

  const refresh = useCallback(
    (manual = false) => {
      if (
        !available ||
        request.current ||
        (!manual && pollingPausedRef.current)
      )
        return;
      if (manual) pollingPausedRef.current = false;
      const controller = new AbortController();
      request.current = controller;
      const read = loadStats
        ? loadStats(sessionId!, controller.signal)
        : sessionActions!.getStats();
      read
        .then((snapshot) => {
          if (controller.signal.aborted) return;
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
        })
        .catch((loadError: unknown) => {
          if (controller.signal.aborted) return;
          // A failed loader may still have sibling requests in flight.
          controller.abort();
          if (running && isTransientSessionReadError(loadError)) {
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
          if (request.current === controller) request.current = null;
        });
    },
    [available, loadStats, running, sessionActions, sessionId, t],
  );

  useEffect(() => {
    setStatus(null);
    setError(null);
  }, [sessionId, loadStats, sessionActions]);

  useEffect(() => {
    if (!available) return;
    pollingPausedRef.current = false;
    setSessionMismatch(false);
    refresh();
    const interval = running
      ? window.setInterval(() => {
          if (document.visibilityState === 'visible') refresh();
        }, POLL_INTERVAL_MS)
      : undefined;
    return () => {
      request.current?.abort();
      request.current = null;
      window.clearInterval(interval);
    };
  }, [available, refresh, revision, running]);

  const hasModels = status !== null && flattenModels(status.models).length > 0;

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
      ) : !available || sessionMismatch ? (
        <div className={styles.empty}>{t('tokenUsage.unavailable')}</div>
      ) : status === null || (sessionId && status.sessionId !== sessionId) ? (
        <div className={styles.empty}>{t('common.loading')}</div>
      ) : (
        <>
          {!!status.notices?.length && (
            <div role="status" className={styles.notice}>
              {status.notices.join(' ')}
            </div>
          )}
          {hasModels || (loadStats && status.tools.totalCalls > 0) ? (
            <TokenUsageBody
              status={status}
              lastUpdated={lastUpdated}
              onRefresh={() => refresh(true)}
            />
          ) : (
            <div className={styles.empty}>
              {t(loadStats ? 'tokenUsage.unavailable' : 'tokenUsage.noData')}
            </div>
          )}
        </>
      )}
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

function toolAverage(tool: SessionUsageToolStats) {
  const samples = tool.measuredCount ?? tool.count;
  if (!samples) return undefined;
  // An incomplete wrapper may also contain unallocated wall time from
  // children outside the measured sample set.
  const duration =
    tool.measuredCount !== undefined && tool.timing
      ? tool.timing.attributedMs + tool.timing.overlapMs
      : tool.durationMs;
  return formatDuration(duration / samples);
}

interface TimeBreakdown {
  incomplete: boolean;
  apiTimeUnknown: boolean;
  toolTimeUnknown: boolean;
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
}

function TokenUsageBody({
  status,
  lastUpdated,
  onRefresh,
}: {
  status: SessionUsageStatsDetailSnapshot;
  lastUpdated: number;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const entries = flattenModels(status.models);
  const totals = summarizeSessionUsage(status);
  const time = useTimeBreakdown(status, entries);
  const { generation } = totals;
  const speed = outputSpeed(generation, totals.legacySpeed);
  const showTokens = entries.some(({ metrics }) => !metrics.tokensUnknown);
  const figures: Array<{ label: string; value: string; wide?: true }> = [
    ...(showTokens
      ? [
          {
            label: t('tokenUsage.total'),
            value: formatCompact(totals.total),
            wide: true as const,
          },
        ]
      : []),
    ...(!status.cacheHitUnknown && showTokens
      ? [
          {
            label: t('tokenUsage.cacheHit'),
            value: `${percentOf(Math.min(totals.cached, totals.prompt), totals.prompt).toFixed(1)}%`,
          },
        ]
      : []),
    ...(entries.length || !time.toolTimeUnknown
      ? [
          {
            label: t(
              time.incomplete
                ? 'tokenUsage.attributedTime'
                : 'tokenUsage.totalTime',
            ),
            value: formatDuration(time.apiMs + time.toolMs),
          },
        ]
      : []),
    ...(speed !== undefined
      ? [
          {
            label: t('tokenUsage.outputSpeed'),
            value: t('tokenUsage.tokensPerSecond', { rate: speed.toFixed(1) }),
          },
        ]
      : []),
    ...(generation.timedRequests > 0
      ? [
          {
            label: t('tokenUsage.firstToken'),
            value: formatDuration(
              generation.totalTtftMs / generation.timedRequests,
            ),
          },
        ]
      : []),
  ];

  return (
    <>
      <div className={styles.heroMeta}>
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
          <span className={styles.updatedAt}>
            {t('tokenUsage.updatedAt', {
              time: new Date(lastUpdated).toLocaleTimeString(),
            })}
          </span>
        )}
      </div>
      <dl className={styles.hero} data-testid="token-usage-hero">
        {figures.map(({ label, value, wide }) => (
          <div key={label} data-wide={wide}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      <div className={styles.boards}>
        {showTokens && (
          <TokenSection status={status} entries={entries} totals={totals} />
        )}
        {time.rows.length + time.excludedTools.length > 0 && (
          <TimeSection
            time={time}
            executionOnly={status.toolTimeNote === 'executionOnly'}
          />
        )}
        {entries.length > 0 && (
          <PerformanceSection entries={entries} totals={totals} />
        )}
        <ToolSection status={status} />
        <TrendSection entries={entries} legacySpeed={totals.legacySpeed} />
      </div>
    </>
  );
}

function useTimeBreakdown(
  status: SessionUsageStatsDetailSnapshot,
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
  const byName = status.tools.byName;
  const toolRows: TimeRow[] = [];
  const excludedTools: TimeBreakdown['excludedTools'] = [];
  const legacyToolMs = byName ? 0 : status.tools.totalDurationMs;
  let hasOverlap = false;
  let hasUnallocated = legacyToolMs > 0;
  for (const [name, tool] of Object.entries(byName ?? {})) {
    if (tool.count <= 0) continue;
    if (!tool.durationMs && tool.measuredCount === 0) continue;
    const average = toolAverage(tool);
    const overlap = tool.timing?.overlapMs ?? 0;
    const attributed =
      NESTED_RUN_TOOLS.has(name) || tool.measuredCount !== undefined
        ? (tool.timing?.attributedMs ?? 0)
        : tool.durationMs - overlap;
    const unallocated = Math.max(0, tool.durationMs - attributed - overlap);
    const excluded = overlap > 0 || unallocated > 0;
    const row: TimeRow = {
      key: `tool:${name}`,
      name: localizeToolDisplayName(name, t),
      title: name,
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
      detail:
        average &&
        t(excluded ? 'tokenUsage.fullToolDetail' : 'tokenUsage.toolDetail', {
          name,
          duration: average,
          success: formatCount(tool.success),
          count: formatCount(tool.count),
        }),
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
    incomplete:
      !apiRows.length || hasUnallocated || !!status.tools.timingIncomplete,
    apiTimeUnknown: !apiRows.length,
    toolTimeUnknown:
      !!status.tools.timingIncomplete && toolRows.length === 0 && !hasOverlap,
    apiMs: apiRows.reduce((sum, row) => sum + row.durationMs, 0),
    toolMs: toolRows.reduce((sum, row) => sum + row.durationMs, 0),
    rows: [...apiRows, ...toolRows].sort((a, b) => b.durationMs - a.durationMs),
    excludedTools,
    hasOverlap,
    hasUnallocated,
    legacyToolMs,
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

const BOARD_STATE_KEY = 'qwen-code-web-shell-usage-boards';

/** Open until the user says otherwise. */
const DEFAULT_OPEN_BOARDS = ['tokens'];

function readOpenBoards(): string[] {
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(BOARD_STATE_KEY) ?? 'null',
    );
    return Array.isArray(stored) ? stored.map(String) : DEFAULT_OPEN_BOARDS;
  } catch {
    return DEFAULT_OPEN_BOARDS;
  }
}

/** A collapsible board; its summary stays readable while closed. */
function Section({
  id,
  title,
  summary,
  lazy,
  children,
}: {
  id: string;
  title: string;
  summary: ReactNode;
  /** Render the body only while open, for content that measures itself. */
  lazy?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => readOpenBoards().includes(id));
  return (
    <details
      className={styles.section}
      data-testid={`token-usage-${id}`}
      open={open}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        const next = event.currentTarget.open;
        setOpen(next);
        try {
          const others = readOpenBoards().filter((board) => board !== id);
          window.localStorage.setItem(
            BOARD_STATE_KEY,
            JSON.stringify(next ? [...others, id] : others),
          );
        } catch {
          // The board still opens; it just is not remembered.
        }
      }}
    >
      <summary className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>{title}</h3>
        <span className={styles.sectionSummary}>{summary}</span>
        <ChevronRightIcon
          className={styles.collapseIcon}
          size={14}
          aria-hidden="true"
        />
      </summary>
      <div className={styles.sectionBody}>{(open || !lazy) && children}</div>
    </details>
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
  share: number | undefined;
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
      {share !== undefined && (
        <>
          <span className={styles.rowShare}>{share.toFixed(1)}%</span>
          <span className={styles.rowBar} aria-hidden="true">
            <span style={{ width: `${Math.min(share, 100)}%` }} />
          </span>
        </>
      )}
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
  status: SessionUsageStatsDetailSnapshot;
  entries: ModelEntry[];
  totals: ReturnType<typeof summarizeSessionUsage>;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<'models' | 'agents'>('models');
  const grandTotal = totals.total;
  const splitUnknown = entries.some(
    ({ metrics }) => metrics.tokens.splitUnknown,
  );
  const cached = status.cacheHitUnknown
    ? 0
    : Math.min(totals.cached, totals.prompt);
  const output = entries.some(({ metrics }) => metrics.tokens.thoughtsUnknown)
    ? `${t('tokenUsage.output')}: ${formatCompact(totals.output)}`
    : t('tokenUsage.outputDetail', {
        count: formatCompact(totals.output),
        thoughts: formatCompact(totals.thoughts),
      });
  const uncached = totals.prompt - cached;
  const cacheRate = percentOf(cached, totals.prompt).toFixed(1);
  const showAgents = view === 'agents' && status.sources !== undefined;

  return (
    <Section
      id="tokens"
      title={t('tokenUsage.tokens')}
      summary={
        splitUnknown ? (
          formatCompact(grandTotal)
        ) : (
          <CompositionBar
            label={
              status.cacheHitUnknown
                ? `${t('tokenUsage.inputTotal', { count: formatCompact(totals.prompt) })} · ${output}`
                : t('tokenUsage.tokenComposition', {
                    input: formatCompact(totals.prompt),
                    percent: cacheRate,
                    output: formatCompact(totals.output),
                  })
            }
            parts={[
              { key: 'cached', kind: 'cached', share: cached },
              { key: 'uncached', kind: 'uncached', share: uncached },
              { key: 'output', kind: 'output', share: totals.output },
            ]}
          />
        )
      }
    >
      <div className={styles.bodyHeader}>
        <span className={styles.sectionAside}>
          {!splitUnknown &&
            t('tokenUsage.inputTotal', {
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
      {!splitUnknown && (
        <ul className={styles.legend}>
          {!status.cacheHitUnknown && (
            <>
              <li data-kind="cached">
                {t('tokenUsage.cachedDetail', {
                  count: formatCompact(cached),
                  percent: cacheRate,
                })}
              </li>
              <li data-kind="uncached">
                {t('tokenUsage.uncachedDetail', {
                  count: formatCompact(uncached),
                })}
              </li>
            </>
          )}
          <li data-kind="output">{output}</li>
        </ul>
      )}
      <div className={styles.rows}>
        {showAgents ? (
          <AgentRows status={status} totals={totals} />
        ) : (
          entries
            .filter((entry) => !entry.metrics.tokensUnknown)
            .map((entry) => (
              <UsageRow
                key={entry.key}
                color={entry.color}
                name={entry.label}
                title={entry.key}
                caption={
                  !(entry.metrics.cacheHitUnknown ?? status.cacheHitUnknown) &&
                  t('tokenUsage.rowCacheRate', {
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
                    cacheUnknown={
                      entry.metrics.cacheHitUnknown ?? status.cacheHitUnknown
                    }
                  />
                }
              />
            ))
        )}
      </div>
    </Section>
  );
}

function AgentRows({
  status,
  totals,
}: {
  status: SessionUsageStatsDetailSnapshot;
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
      total: remaining.total - totalTokens(tokens),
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
  const mainTotal = Math.max(0, mainRemainder.total);
  const mainInput = Math.min(mainRemainder.prompt, mainTotal);
  const mainOutput = mainTotal - mainInput;
  const mainTokens = status.mainTokens ?? {
    prompt: mainInput,
    // Normalized output keeps the legacy fallback from adding reasoning again.
    candidates: mainOutput,
    total: mainTotal,
    cached: Math.min(mainRemainder.cached, mainInput),
    thoughts: Math.min(mainRemainder.thoughts, mainOutput),
  };
  // Partial sources may use token fallbacks that the merged model did not.
  const showShares =
    status.mainTokens === undefined ||
    mainRemainder.total ===
      (status.mainTokens === null ? 0 : totalTokens(mainTokens));
  const mainName = t('tokenUsage.mainAgent');
  return (
    <>
      {status.mainTokens !== null && (
        <UsageRow
          color="agent"
          name={mainName}
          title={mainName}
          value={formatCompact(totalTokens(mainTokens))}
          share={
            showShares
              ? percentOf(totalTokens(mainTokens), grandTotal)
              : undefined
          }
          detail={
            <TokenDetails
              tokens={mainTokens}
              cacheUnknown={status.cacheHitUnknown}
            />
          }
          data-main-agent
        />
      )}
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
            share={
              showShares
                ? percentOf(totalTokens(source.tokens), grandTotal)
                : undefined
            }
            detail={
              <TokenDetails
                tokens={source.tokens}
                cacheUnknown={source.cacheHitUnknown ?? status.cacheHitUnknown}
              />
            }
            data-source-id={source.id}
          />
        );
      })}
    </>
  );
}

function TokenDetails({
  tokens,
  cacheUnknown,
}: {
  tokens: TokenCounts;
  cacheUnknown?: boolean;
}) {
  const { t } = useI18n();
  if (tokens.splitUnknown) return t('tokenUsage.partial');
  const input = inputTokens(tokens);
  const metrics = [
    {
      label: t('tokenUsage.input'),
      value: cacheUnknown
        ? formatCompact(input)
        : t('tokenUsage.inputWithCacheRate', {
            count: formatCompact(input),
            percent: percentOf(tokens.cached, input).toFixed(1),
          }),
    },
    ...(cacheUnknown
      ? []
      : [
          {
            label: t('tokenUsage.cached'),
            value: formatCompact(tokens.cached),
          },
        ]),
    {
      label: t('tokenUsage.output'),
      value: formatCompact(outputTokens(tokens)),
    },
    ...(tokens.thoughtsUnknown
      ? []
      : [
          {
            label: t('tokenUsage.thoughts'),
            value: formatCompact(tokens.thoughts),
          },
        ]),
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

function TimeSection({
  time,
  executionOnly,
}: {
  time: TimeBreakdown;
  executionOnly: boolean;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const total = time.apiMs + time.toolMs;
  const hidden = time.rows.slice(TIME_ROW_LIMIT);
  const visible = showAll ? time.rows : time.rows.slice(0, TIME_ROW_LIMIT);
  const apiShare = percentOf(time.apiMs, total).toFixed(1);
  const toolShare = total > 0 ? (100 - Number(apiShare)).toFixed(1) : '0.0';
  const showShares = !time.apiTimeUnknown && !time.toolTimeUnknown;
  const compositionLabel = t('tokenUsage.timeComposition', {
    api: apiShare,
    tools: toolShare,
  });
  return (
    <Section
      id="time"
      title={t('tokenUsage.time')}
      summary={
        time.apiTimeUnknown && time.toolTimeUnknown ? (
          t('tokenUsage.incompleteTiming')
        ) : !showShares ? (
          time.apiTimeUnknown ? (
            `${t('tokenUsage.tools')} · ${formatDuration(time.toolMs)}`
          ) : (
            `API · ${formatDuration(time.apiMs)}`
          )
        ) : (
          <span className={styles.timeComposition}>
            <span className={styles.timeCompositionLabel} aria-hidden="true">
              {compositionLabel}
            </span>
            <CompositionBar
              label={compositionLabel}
              parts={[
                { key: 'api', kind: 'api', share: time.apiMs },
                { key: 'tools', kind: 'tools', share: time.toolMs },
              ]}
            />
          </span>
        )
      }
    >
      {(!time.apiTimeUnknown || !time.toolTimeUnknown) && (
        <div className={styles.bodyHeader}>
          <span className={styles.sectionAside}>
            {t(
              time.incomplete
                ? 'tokenUsage.attributedTimeTotal'
                : 'tokenUsage.timeTotal',
              { duration: formatDuration(total) },
            )}
          </span>
        </div>
      )}
      {showShares && (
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
      <div className={styles.rows}>
        {visible.map((row) => (
          <UsageRow
            key={row.key}
            color={row.color}
            name={row.name}
            title={row.title}
            caption={row.caption}
            value={formatDuration(row.durationMs)}
            share={showShares ? percentOf(row.durationMs, total) : undefined}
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
      <p className={styles.approvalNote}>
        {t(
          executionOnly
            ? 'tokenUsage.executionOnly'
            : 'tokenUsage.approvalTimeNote',
        )}
      </p>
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
function ToolSection({ status }: { status: SessionUsageStatsDetailSnapshot }) {
  const { t } = useI18n();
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
            name={localizeToolDisplayName(name, t)}
            title={name}
            caption={
              <span className={styles.toolsCaption}>
                {tool.measuredCount !== 0 &&
                  t('tokenUsage.toolAverage', {
                    duration: toolAverage(tool)!,
                  })}
                {tool.fail > 0 && (
                  <span className={styles.unsuccessfulCount}>
                    {tool.measuredCount !== 0 && ' · '}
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
  entries,
  legacySpeed,
}: {
  entries: ModelEntry[];
  legacySpeed: boolean;
}) {
  const { t } = useI18n();
  const trendSeries: TrendSeries[] = entries
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      color: entry.color,
      samples: entry.metrics.timingSamples ?? [],
      legacySpeed,
      failures: entry.metrics.failures?.recent ?? [],
    }))
    .filter((s) => s.samples.length > 0 || s.failures.length > 0);
  if (trendSeries.length === 0) return null;
  // One scale for every model's spread so their positions compare directly.
  const speedScaleMax = Math.max(
    0,
    ...trendSeries.flatMap((s) =>
      s.samples.map((sample) => sampleSpeed(sample, legacySpeed) ?? 0),
    ),
  );
  return (
    <Section
      id="speed"
      lazy
      title={t('tokenUsage.speedDetails')}
      summary={t('tokenUsage.timedRequests', {
        count: formatCount(
          entries.reduce(
            (sum, { metrics }) =>
              sum +
              (metrics.generation?.timedRequests ??
                metrics.timingSamples?.length ??
                0),
            0,
          ),
        ),
      })}
    >
      <TokenUsageTrend series={trendSeries} />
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
                {series.label}
              </span>
              <SpeedSpread
                samples={series.samples}
                legacy={legacySpeed}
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
  const generationCount =
    generation?.generationCount ?? generation?.timedRequests ?? 0;
  const timing = {
    ttft:
      generation && generation.timedRequests > 0
        ? generation.totalTtftMs / generation.timedRequests
        : undefined,
    generation:
      showGeneration && generationTotal !== undefined && generationCount > 0
        ? generationTotal / generationCount
        : undefined,
    speed,
  };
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
    ...(timing.ttft !== undefined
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
        <FailureKinds byKind={m.failures.byKind} />
      )}
    </div>
  );
}

function FailureKinds({ byKind }: { byKind: Record<string, number> }) {
  const { t } = useI18n();
  const text = t('tokenUsage.failuresByKind', {
    kinds: Object.entries(byKind)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([kind, count]) => `${kind} ×${formatCount(count)}`)
      .join(' · '),
  });
  return (
    <div className={styles.failureKinds} title={text}>
      {text}
    </div>
  );
}
