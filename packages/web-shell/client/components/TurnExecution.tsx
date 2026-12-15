import { Fragment, memo } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { useI18n } from '../i18n';
import { formatContextTokens } from '../utils/formatTokenCount';
import { formatTurnDuration } from '../utils/turnDuration';
import {
  collectCompletedToolSummaryEntries,
  type ToolSummaryKind,
} from './messages/ToolGroup';
import {
  localizeToolDisplayName,
  sanitizeControlChars,
} from './messages/toolFormatting';
import turnCollapseStyles from './TurnCollapseRow.module.css';

type Translate = ReturnType<typeof useI18n>['t'];
type TurnStatIconKind = ToolSummaryKind | 'failed' | 'total';

export interface TurnHeaderMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  toolCallCount?: number;
  thinkingCount?: number;
}

function durationMetricText(
  elapsedMs: number | undefined,
  t: Translate,
): string {
  return elapsedMs !== undefined && elapsedMs >= 0
    ? formatTurnDuration(elapsedMs, t)
    : '';
}

function turnHeaderDurationText(
  elapsedMs: number | undefined,
  t: Translate,
  isLive: boolean,
): string {
  if (elapsedMs === undefined || elapsedMs < 0) return '';
  const totalSeconds = Math.max(0, Math.ceil(elapsedMs / 1000));
  if (!isLive && totalSeconds >= 3600) {
    return formatTurnDuration(Math.floor(totalSeconds / 60) * 60_000, t);
  }
  return formatTurnDuration(elapsedMs, t);
}

function tokenMetricText(
  collapse: TurnHeaderMetrics,
  t: Translate,
  compact = false,
): string {
  if (
    collapse.inputTokens === undefined ||
    collapse.outputTokens === undefined
  ) {
    return '';
  }
  const cachedTokens = collapse.cachedTokens ?? 0;
  let cached = '';
  if (cachedTokens > 0 && collapse.inputTokens > 0) {
    const pct = Math.round((cachedTokens / collapse.inputTokens) * 100);
    cached = compact
      ? ` (${pct}% ${t('turn.cached')})`
      : ` (${formatContextTokens(cachedTokens)} ${t('turn.cached')}, ${pct}%)`;
  }
  return `↑${formatContextTokens(collapse.inputTokens)}${cached} ↓${formatContextTokens(
    collapse.outputTokens,
  )}`;
}

function turnMetricParts(
  collapse: TurnHeaderMetrics,
  t: Translate,
  duration: string,
  includeCount = true,
  compactTokens = false,
): string[] {
  const parts: string[] = duration ? [duration] : [];
  const tokenMetric = tokenMetricText(collapse, t, compactTokens);
  if (tokenMetric) parts.push(tokenMetric);
  if (includeCount && collapse.toolCallCount) {
    parts.push(t('turn.toolCalls', { count: collapse.toolCallCount }));
  }
  if (collapse.thinkingCount !== undefined && collapse.thinkingCount > 0) {
    parts.push(t('turn.thinkingCount', { count: collapse.thinkingCount }));
  }
  return parts;
}

const WRENCH_ICON_PATH =
  'M11.8 2.6a3.3 3.3 0 0 0-4.1 4.1L3 11.4a1.2 1.2 0 1 0 1.7 1.7l4.7-4.7a3.3 3.3 0 0 0 4.1-4.1l-1.9 1.9-1.7-1.7 1.9-1.9Z';

const STAT_ICON_PATHS: Record<TurnStatIconKind, string> = {
  failed:
    'M2 8a6 6 0 1 0 12 0a6 6 0 1 0-12 0M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5',
  editedFiles:
    'M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.7-7.5Z',
  ranCommands: 'M2.5 4.5 6 8l-3.5 3.5M7.5 11.5h6',
  readFiles: 'M4 2h5.5L13 5.5V14H4V2ZM9.5 2v3.5H13M6 8.5h4M6 11h4',
  searched: 'M2.5 7a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0m8 3.5 3 3',
  ranAgents:
    'M4.5 5h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM8 2.5V5M6 9v.5M10 9v.5',
  updatedTodos: 'M2.5 5l1.3 1.3L6 4M8 5h5.5M2.5 11l1.3 1.3L6 10M8 11h5.5',
  askedQuestions:
    'M2 8a6 6 0 1 0 12 0a6 6 0 1 0-12 0M6.3 6.3a1.8 1.8 0 0 1 3.4.6c0 1.2-1.7 1.5-1.7 2.6M8 11.8v.1',
  otherTools: WRENCH_ICON_PATH,
  total: WRENCH_ICON_PATH,
};

function TurnStatIcon({ kind }: { kind: TurnStatIconKind }) {
  return (
    <svg
      className={turnCollapseStyles.iconStatSvg}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={STAT_ICON_PATHS[kind]} />
    </svg>
  );
}

export function TurnSummaryItems({
  items,
  firstItemClassName,
}: {
  items: readonly string[];
  firstItemClassName?: string;
}) {
  return (
    <>
      {items.map((text, idx) => (
        <Fragment key={idx}>
          {idx > 0 && (
            <span className={turnCollapseStyles.itemSep} aria-hidden="true">
              {' · '}
            </span>
          )}
          <span
            className={
              idx === 0 && firstItemClassName
                ? `${turnCollapseStyles.summaryItem} ${firstItemClassName}`
                : turnCollapseStyles.summaryItem
            }
          >
            {text}
          </span>
        </Fragment>
      ))}
    </>
  );
}

declare const __QWEN_HTML_EXPORT__: true | undefined;

function singleEditName(tools: ACPToolCall[]) {
  let path: string | undefined;
  for (const { args, content, locations } of tools) {
    const candidates = [
      args?.file_path,
      args?.filePath,
      args?.path,
      ...(content ?? []).map((item) => item.path),
      ...(locations ?? []).map((location) => location.file),
    ];
    const target = candidates.find((value) => value !== undefined);
    if (
      typeof target !== 'string' ||
      candidates.some((value) => value !== undefined && value !== target) ||
      (path !== undefined && path !== target)
    ) {
      return;
    }
    path = target;
  }
  const name = path?.split(path.startsWith('/') ? '/' : /[\\/]/).pop();
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.trim() !== name ||
    /[\t\n\u2028\u2029]/.test(name)
  )
    return;
  return sanitizeControlChars(name) === name ? name : undefined;
}

export const TurnExecution = memo(function TurnExecution({
  tools,
  compactIcons = false,
}: {
  tools: ACPToolCall[];
  compactIcons?: boolean;
}) {
  const { t } = useI18n();
  const completed: ACPToolCall[] = [];
  let failed = 0;
  for (const tool of tools) {
    if (tool.wasCancelled) continue;
    if (tool.status === 'failed') failed++;
    if (tool.status === 'completed') completed.push(tool);
  }
  const actions = collectCompletedToolSummaryEntries(completed, t, false, true);
  if (
    typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
    completed.length === tools.length &&
    actions.length === 1 &&
    actions[0].kind === 'editedFiles'
  ) {
    const name = singleEditName(completed);
    if (name) {
      const label = `${localizeToolDisplayName('edit', t)} ${name}`;
      return (
        <span
          data-turn-execution
          data-turn-execution-mode={compactIcons ? 'icons' : undefined}
          data-turn-stat="editedFiles"
          className={
            compactIcons
              ? turnCollapseStyles.iconStat
              : turnCollapseStyles.executionGroup
          }
          title={label}
          aria-label={label}
        >
          {compactIcons && <TurnStatIcon kind="editedFiles" />}
          <span className={turnCollapseStyles.editName}>
            {compactIcons ? name : label}
          </span>
        </span>
      );
    }
  }
  const stats: Array<{
    kind: TurnStatIconKind;
    count: number;
    label: string;
    failed?: boolean;
  }> = [];
  if (failed > 0) {
    stats.push({
      kind: 'failed',
      count: failed,
      label: t('turn.failedCalls', { count: failed }),
      failed: true,
    });
  }
  for (const action of actions) {
    stats.push({
      kind: action.kind,
      count: action.count,
      label: action.text,
    });
  }
  if (stats.length === 0) {
    stats.push({
      kind: 'total',
      count: tools.length,
      label: t('turn.toolCalls', { count: tools.length }),
    });
  }

  if (compactIcons) {
    return (
      <span
        data-turn-execution
        data-turn-execution-mode="icons"
        className={turnCollapseStyles.iconStatGroup}
      >
        {stats.map((stat) => (
          <span
            key={stat.kind}
            data-turn-stat={stat.kind}
            className={
              stat.failed
                ? `${turnCollapseStyles.iconStat} ${turnCollapseStyles.iconStatFailed}`
                : turnCollapseStyles.iconStat
            }
            title={stat.label}
            aria-label={stat.label}
          >
            <TurnStatIcon kind={stat.kind} />
            <span className={turnCollapseStyles.iconStatCount}>
              {stat.count}
            </span>
          </span>
        ))}
      </span>
    );
  }

  return (
    <span data-turn-execution className={turnCollapseStyles.executionGroup}>
      <TurnSummaryItems
        items={stats.map((stat) => stat.label)}
        firstItemClassName={
          failed > 0 ? 'font-medium text-destructive' : undefined
        }
      />
    </span>
  );
});

export function TurnCollapseLabel({
  tools,
  turnCollapse,
  displayElapsedMs,
  isLive,
  narrow = false,
}: {
  tools: ACPToolCall[];
  turnCollapse: TurnHeaderMetrics;
  displayElapsedMs: number | undefined;
  isLive: boolean;
  narrow?: boolean;
}) {
  const { t } = useI18n();
  const fullDuration = durationMetricText(displayElapsedMs, t);
  const displayDuration = turnHeaderDurationText(displayElapsedMs, t, isLive);
  const actionFirst = tools.length > 0 && !isLive;
  const fullTitle = turnMetricParts(
    turnCollapse,
    t,
    fullDuration,
    true,
    false,
  ).join(' · ');

  if (narrow) {
    const narrowMetricParts = turnMetricParts(turnCollapse, t, '', false, true);
    return (
      <span
        className={`${turnCollapseStyles.processedLabel} ${turnCollapseStyles.processedLabelNarrow}`}
        title={fullTitle}
      >
        <span className={turnCollapseStyles.narrowPrimaryRow}>
          <span className={turnCollapseStyles.narrowPrimaryMain}>
            {!actionFirst && (
              <span className={turnCollapseStyles.narrowStatus}>
                {isLive ? t('turn.processing') : t('turn.processed')}
              </span>
            )}
            {tools.length > 0 && <TurnExecution tools={tools} compactIcons />}
          </span>
          {displayDuration && (
            <span
              className={turnCollapseStyles.durationAnchor}
              data-turn-duration
            >
              {displayDuration}
            </span>
          )}
        </span>
        {narrowMetricParts.length > 0 && (
          <span
            className={`${turnCollapseStyles.summaryMetrics} ${turnCollapseStyles.summaryMetricsNarrow}`}
          >
            <TurnSummaryItems items={narrowMetricParts} />
          </span>
        )}
      </span>
    );
  }

  const wideMetricParts = turnMetricParts(
    turnCollapse,
    t,
    actionFirst ? displayDuration : '',
    false,
    false,
  );
  return (
    <span className={turnCollapseStyles.processedLabel} title={fullTitle}>
      {!actionFirst && (
        <span className={turnCollapseStyles.statusSegment}>
          <span className={turnCollapseStyles.summaryItem}>
            {isLive ? t('turn.processing') : t('turn.processed')}
            {displayDuration && ` ${displayDuration}`}
          </span>
          {tools.length > 0 && (
            <span className={turnCollapseStyles.itemSep} aria-hidden="true">
              {' · '}
            </span>
          )}
        </span>
      )}
      {tools.length > 0 && <TurnExecution tools={tools} />}
      {wideMetricParts.length > 0 && (
        <span className={turnCollapseStyles.summaryMetrics}>
          <span
            className={turnCollapseStyles.metricsLeadSep}
            aria-hidden="true"
          >
            {' · '}
          </span>
          <TurnSummaryItems items={wideMetricParts} />
        </span>
      )}
    </span>
  );
}
