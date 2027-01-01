import { Fragment, memo } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { useI18n, type WebShellLanguage } from '../i18n';
import { isCoarsePointerDevice } from '../hooks/useIsTouchComposer';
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
import {
  TurnSummaryTooltip,
  TurnTooltipProvider,
  useTurnTooltipEnabled,
} from './TurnSummaryTooltip';
import turnCollapseStyles from './TurnCollapseRow.module.css';

export { TurnTooltipProvider };

type Translate = ReturnType<typeof useI18n>['t'];
type TurnStatIconKind = ToolSummaryKind | 'total';

interface TurnStatItem {
  kind: TurnStatIconKind;
  count: number;
  label: string;
}

interface TurnExecutionSummary {
  hasFailure?: boolean;
  singleEdit?: {
    name: string;
    label: string;
  };
  stats: TurnStatItem[];
}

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
      ? ` (${pct}%)`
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
): string[] {
  const parts: string[] = duration ? [duration] : [];
  const tokenMetric = tokenMetricText(collapse, t, false);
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
  waited: 'M2 8a6 6 0 1 0 12 0a6 6 0 1 0-12 0M8 4.5V8l2.5 1.5',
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

export function TurnSummaryItems({ items }: { items: readonly string[] }) {
  return (
    <>
      {items.map((text, idx) => (
        <Fragment key={idx}>
          {idx > 0 && (
            <span className={turnCollapseStyles.itemSep} aria-hidden="true">
              {' · '}
            </span>
          )}
          <span className={turnCollapseStyles.summaryItem}>{text}</span>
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

function buildTurnExecutionSummary(
  tools: ACPToolCall[],
  t: Translate,
): TurnExecutionSummary {
  const completed: ACPToolCall[] = [];
  const settled: ACPToolCall[] = [];
  for (const tool of tools) {
    if (tool.wasCancelled) continue;
    if (tool.status === 'completed') {
      completed.push(tool);
      settled.push(tool);
    } else if (tool.status === 'failed') {
      settled.push(tool);
    }
  }
  const actions = collectCompletedToolSummaryEntries(settled, t, false, true);
  if (
    typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
    completed.length === tools.length &&
    actions.length === 1 &&
    actions[0].kind === 'editedFiles'
  ) {
    const name = singleEditName(completed);
    if (name) {
      const label = `${localizeToolDisplayName('edit', t)} ${name}`;
      return {
        singleEdit: { name, label },
        stats: [
          {
            kind: 'editedFiles',
            count: actions[0].count,
            label,
          },
        ],
      };
    }
  }
  const stats: TurnStatItem[] = actions.map((action) => ({
    kind: action.kind,
    count: action.count,
    label: action.text,
  }));
  if (stats.length === 0) {
    stats.push({
      kind: 'total',
      count: tools.length,
      label: t('turn.toolCalls', { count: tools.length }),
    });
  }

  return {
    stats,
    hasFailure: settled.length !== completed.length,
  };
}

function renderTurnExecutionSummary(
  summary: TurnExecutionSummary,
  compactIcons: boolean,
  hideTitles: boolean,
) {
  const { singleEdit, stats } = summary;
  if (singleEdit) {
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
        title={hideTitles ? undefined : singleEdit.label}
        aria-label={singleEdit.label}
      >
        {compactIcons && <TurnStatIcon kind="editedFiles" />}
        <span className={turnCollapseStyles.editName}>
          {compactIcons ? singleEdit.name : singleEdit.label}
        </span>
      </span>
    );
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
            className={turnCollapseStyles.iconStat}
            title={hideTitles ? undefined : stat.label}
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
      <TurnSummaryItems items={stats.map((stat) => stat.label)} />
    </span>
  );
}

export const TurnExecution = memo(function TurnExecution({
  tools,
  compactIcons = false,
}: {
  tools: ACPToolCall[];
  compactIcons?: boolean;
}) {
  const { t } = useI18n();
  return renderTurnExecutionSummary(
    buildTurnExecutionSummary(tools, t),
    compactIcons,
    false,
  );
});

export function getTurnLayout(width: number): 'wide' | 'phone' | 'compact' {
  // The list includes 40px of padding beyond the 600px turn-status breakpoint.
  if (!width || width >= 640) return 'wide';
  if (
    typeof __QWEN_HTML_EXPORT__ !== 'undefined' ||
    width < 480 ||
    isCoarsePointerDevice()
  )
    return 'phone';
  return 'compact';
}

const SHORT_ACTION_LABELS: Record<
  WebShellLanguage,
  Record<ToolSummaryKind, string | readonly [singular: string, plural: string]>
> = {
  'zh-CN': {
    editedFiles: '编辑',
    ranCommands: '命令',
    readFiles: '读取',
    searched: '搜索',
    ranAgents: '智能体',
    updatedTodos: '任务',
    askedQuestions: '提问',
    waited: '等待',
    otherTools: '其他工具',
  },
  'zh-TW': {
    editedFiles: '編輯',
    ranCommands: '命令',
    readFiles: '讀取',
    searched: '搜尋',
    ranAgents: '智慧體',
    updatedTodos: '任務',
    askedQuestions: '提問',
    waited: '等待',
    otherTools: '其他工具',
  },
  en: {
    editedFiles: ['edit', 'edits'],
    ranCommands: ['command', 'commands'],
    readFiles: ['read', 'reads'],
    searched: ['search', 'searches'],
    ranAgents: ['agent', 'agents'],
    updatedTodos: ['task update', 'task updates'],
    askedQuestions: ['question', 'questions'],
    waited: ['wait', 'waits'],
    otherTools: ['other call', 'other calls'],
  },
  ru: {
    editedFiles: 'Правки',
    ranCommands: 'Команды',
    readFiles: 'Чтения',
    searched: 'Поиски',
    ranAgents: 'Агенты',
    updatedTodos: 'Обновления задач',
    askedQuestions: 'Вопросы',
    waited: 'Ожидания',
    otherTools: 'Другие вызовы',
  },
  ar: {
    editedFiles: 'تعديلات',
    ranCommands: 'أوامر',
    readFiles: 'قراءات',
    searched: 'عمليات بحث',
    ranAgents: 'وكلاء',
    updatedTodos: 'تحديثات المهام',
    askedQuestions: 'أسئلة',
    waited: 'انتظار',
    otherTools: 'استدعاءات أخرى',
  },

  ja: {
    editedFiles: '編集',
    ranCommands: 'コマンド',
    readFiles: '読み取り',
    searched: '検索',
    ranAgents: 'エージェント',
    updatedTodos: 'タスク更新',
    askedQuestions: '質問',
    waited: '待機',
    otherTools: 'その他',
  },
};

function formatDesktopActionText(
  stat: TurnStatItem,
  language: WebShellLanguage,
): string {
  if (stat.kind === 'total') return stat.label;
  const entry = SHORT_ACTION_LABELS[language][stat.kind];
  if (typeof entry === 'string') return `${entry} ${stat.count}`;
  return `${stat.count} ${stat.count === 1 ? entry[0] : entry[1]}`;
}

function DesktopActions({
  summary,
  compact,
  tooltipEnabled,
  rowFocusVisible,
}: {
  summary: TurnExecutionSummary;
  compact: boolean;
  tooltipEnabled: boolean;
  rowFocusVisible: boolean;
}) {
  const { t, language } = useI18n();
  const { stats, singleEdit } = summary;
  const mode = compact ? 'compact' : 'labeled';

  if (singleEdit) {
    return (
      <span
        data-turn-execution
        data-turn-execution-mode={mode}
        data-turn-stat="editedFiles"
        className={`${turnCollapseStyles.desktopStat} ${turnCollapseStyles.desktopSingleEdit}`}
        aria-label={singleEdit.label}
      >
        <TurnStatIcon kind="editedFiles" />
        <span
          className={turnCollapseStyles.editName}
          onMouseEnter={(event) => {
            const el = event.currentTarget;
            if (el.scrollWidth > el.clientWidth) {
              el.title = singleEdit.label;
            } else if (el.hasAttribute('title')) {
              el.removeAttribute('title');
            }
          }}
        >
          {singleEdit.label}
        </span>
      </span>
    );
  }

  const maxVisible = compact ? 2 : 3;
  const visibleStats = stats.slice(0, maxVisible);
  const hiddenStats = stats.slice(maxVisible);
  const hiddenCount = hiddenStats.length;
  const hiddenDetailText =
    hiddenCount > 0
      ? hiddenStats
          .map((stat) => formatDesktopActionText(stat, language))
          .join(' · ')
      : '';
  const useRichMoreTooltip =
    tooltipEnabled && typeof __QWEN_HTML_EXPORT__ === 'undefined';
  const moreBadge =
    hiddenCount > 0 ? (
      <span
        className={turnCollapseStyles.desktopMoreKinds}
        data-turn-more-kinds
        aria-label={hiddenDetailText}
        title={useRichMoreTooltip ? undefined : hiddenDetailText}
      >
        {t('toolGroup.moreKinds', { count: hiddenCount }).trim()}
      </span>
    ) : null;

  return (
    <span
      data-turn-execution
      data-turn-execution-mode={mode}
      className={
        compact
          ? `${turnCollapseStyles.desktopActions} ${turnCollapseStyles.desktopActionsCompact}`
          : turnCollapseStyles.desktopActions
      }
    >
      {visibleStats.map((stat, index) => (
        <Fragment key={stat.kind}>
          {index > 0 && ' '}
          <span
            data-turn-stat={stat.kind}
            className={turnCollapseStyles.desktopStat}
            aria-label={stat.label}
          >
            <TurnStatIcon kind={stat.kind} />
            <span>{formatDesktopActionText(stat, language)}</span>
          </span>
        </Fragment>
      ))}
      {moreBadge && (
        <>
          {' '}
          {useRichMoreTooltip ? (
            <TurnSummaryTooltip
              text={hiddenDetailText}
              forceOpen={rowFocusVisible}
            >
              {moreBadge}
            </TurnSummaryTooltip>
          ) : (
            moreBadge
          )}
        </>
      )}
    </span>
  );
}

export interface DesktopTurnSummaryData {
  executionSummary: TurnExecutionSummary | undefined;
  fallbackTitle: string | undefined;
}

export function isFocusVisibleElement(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
}

export function deriveDesktopTurnSummary(
  tools: ACPToolCall[],
  turnCollapse: TurnHeaderMetrics,
  displayElapsedMs: number | undefined,
  t: Translate,
  language: WebShellLanguage,
): DesktopTurnSummaryData {
  const fullDuration = durationMetricText(displayElapsedMs, t);
  const executionSummary =
    tools.length > 0 ? buildTurnExecutionSummary(tools, t) : undefined;
  if (
    typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
    executionSummary?.hasFailure &&
    !language.startsWith('zh')
  ) {
    for (const stat of executionSummary.stats) {
      if (stat.kind === 'total') continue;
      if (language === 'en' && stat.kind !== 'updatedTodos') continue;
      stat.label = formatDesktopActionText(stat, language);
    }
  }
  const executionDetailText =
    executionSummary?.stats.map((stat) => stat.label).join(' · ') ?? '';
  const executionShowsTotalOnly =
    executionSummary?.stats.length === 1 &&
    executionSummary.stats[0]?.kind === 'total';
  const metricsDetailText = turnMetricParts(
    turnCollapse,
    t,
    fullDuration,
    !executionShowsTotalOnly,
  ).join(' · ');
  const fallbackTitle =
    [executionDetailText, metricsDetailText].filter(Boolean).join(' · ') ||
    undefined;
  return {
    executionSummary,
    fallbackTitle,
  };
}

export function TurnCollapseLabel({
  tools,
  turnCollapse,
  displayElapsedMs,
  isLive,
  narrow = false,
  compact = false,
  interactiveParent = false,
  rowFocusVisible = false,
  desktopSummaryData,
}: {
  tools: ACPToolCall[];
  turnCollapse: TurnHeaderMetrics;
  displayElapsedMs: number | undefined;
  isLive: boolean;
  narrow?: boolean;
  compact?: boolean;
  interactiveParent?: boolean;
  rowFocusVisible?: boolean;
  desktopSummaryData?: DesktopTurnSummaryData;
}) {
  const { t, language } = useI18n();
  const tooltipEnabled = useTurnTooltipEnabled();
  const displayDuration = turnHeaderDurationText(displayElapsedMs, t, isLive);
  const actionFirst = tools.length > 0 && !isLive;

  if (narrow) {
    const fullDuration = durationMetricText(displayElapsedMs, t);
    const fullTitle = turnMetricParts(turnCollapse, t, fullDuration, true).join(
      ' · ',
    );
    const narrowTokenMetric = tokenMetricText(turnCollapse, t, true);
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
            {narrowTokenMetric && (
              <span
                className={turnCollapseStyles.narrowTokenMetric}
                data-turn-token-metric
              >
                {narrowTokenMetric}
              </span>
            )}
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
      </span>
    );
  }

  const { executionSummary, fallbackTitle } =
    desktopSummaryData ??
    deriveDesktopTurnSummary(
      tools,
      turnCollapse,
      displayElapsedMs,
      t,
      language,
    );

  const desktopTokenMetric = tokenMetricText(turnCollapse, t, true);
  const hasDesktopMetrics = Boolean(desktopTokenMetric || displayDuration);

  const desktopSummary = (
    <span
      className={turnCollapseStyles.desktopSummary}
      aria-description={!interactiveParent ? fallbackTitle : undefined}
    >
      {!actionFirst && (
        <span className={turnCollapseStyles.statusSegment}>
          <span className={turnCollapseStyles.summaryItem}>
            {isLive ? t('turn.processing') : t('turn.processed')}
          </span>
          {tools.length > 0 && (
            <span className={turnCollapseStyles.itemSep} aria-hidden="true">
              {' · '}
            </span>
          )}
        </span>
      )}
      {/* Tested inline: through a variable, the export bundle keeps the
          desktop branch and outgrows its size limit. */}
      {executionSummary &&
        (typeof __QWEN_HTML_EXPORT__ !== 'undefined' ? (
          renderTurnExecutionSummary(executionSummary, true, false)
        ) : (
          <DesktopActions
            summary={executionSummary}
            compact={compact}
            tooltipEnabled={tooltipEnabled}
            rowFocusVisible={rowFocusVisible}
          />
        ))}
    </span>
  );

  const desktopMetrics = hasDesktopMetrics ? (
    <span className={turnCollapseStyles.desktopMetrics}>
      {desktopTokenMetric && (
        <span
          className={turnCollapseStyles.desktopTokenMetric}
          data-turn-token-metric
        >
          {desktopTokenMetric}
        </span>
      )}
      {desktopTokenMetric && displayDuration && (
        <span className={turnCollapseStyles.itemSep} aria-hidden="true">
          {' · '}
        </span>
      )}
      {displayDuration && (
        <span className={turnCollapseStyles.desktopDuration} data-turn-duration>
          {displayDuration}
        </span>
      )}
    </span>
  ) : null;

  return (
    <span
      className={turnCollapseStyles.processedLabel}
      title={
        typeof __QWEN_HTML_EXPORT__ !== 'undefined' ? fallbackTitle : undefined
      }
    >
      <span className={turnCollapseStyles.desktopPrimaryRow}>
        {desktopSummary}
        {desktopMetrics && <> {desktopMetrics}</>}
      </span>
    </span>
  );
}
