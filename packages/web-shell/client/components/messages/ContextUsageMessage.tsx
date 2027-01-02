import { useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  ContextUsageMemoryDetail,
  ContextUsageReading,
  ContextUsageSkillDetail,
  ContextUsageToolDetail,
} from '../artifacts/contextUsageView';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { getContextUsageLevel } from '../../utils/contextUsage';
import { formatContextTokens as formatTokens } from '../../utils/formatTokenCount';
import styles from './ContextUsageMessage.module.css';

const SENTINEL = 'web-shell:context-usage:v1:';

export function createContextUsageMessageData(
  status: DaemonSessionContextUsageStatus,
) {
  return { type: SENTINEL, status };
}

export function serializeContextUsageMessage(
  status: DaemonSessionContextUsageStatus,
): string {
  return `${SENTINEL}${JSON.stringify(status)}`;
}

export function parseContextUsageMessage(
  content: string,
  data?: unknown,
): DaemonSessionContextUsageStatus | null {
  const structured = data as
    | ReturnType<typeof createContextUsageMessageData>
    | undefined;
  if (
    structured?.type === SENTINEL &&
    typeof structured.status?.usage?.totalTokens === 'number'
  ) {
    return structured.status;
  }
  if (!content.startsWith(SENTINEL)) return null;
  try {
    const parsed = JSON.parse(content.slice(SENTINEL.length));
    if (!parsed?.usage || typeof parsed.usage.totalTokens !== 'number') {
      return null;
    }
    return parsed as DaemonSessionContextUsageStatus;
  } catch {
    return null;
  }
}

function formatPercentage(tokens: number, contextWindowSize: number): string {
  if (contextWindowSize <= 0) return '0.0';
  const percentage = (tokens / contextWindowSize) * 100;
  if (percentage > 100) return '>100';
  return percentage.toFixed(1);
}

function sortByTokens<T extends { tokens: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.tokens - a.tokens);
}

function ProgressBar({
  usedPercentage,
  bufferPercentage,
  markThreshold,
}: {
  usedPercentage: number;
  bufferPercentage: number;
  markThreshold: boolean;
}) {
  const usedLevel = getContextUsageLevel(usedPercentage);
  const usedCount = Math.min(usedPercentage, 100);
  const bufferCount = Math.min(
    bufferPercentage,
    Math.max(0, 100 - usedPercentage),
  );
  const freeCount = Math.max(0, 100 - usedCount - bufferCount);

  const usedColor =
    usedLevel === 'error'
      ? 'var(--error-color)'
      : usedLevel === 'warning'
        ? 'var(--warning-color)'
        : 'var(--agent-blue-500)';
  return (
    <div
      className={styles.progress}
      data-web-shell-context-meter
      aria-hidden="true"
    >
      {markThreshold && (
        <i
          className={styles.threshold}
          style={{ insetInlineEnd: `${bufferPercentage}%` }}
        />
      )}
      <span style={{ width: `${usedCount}%`, background: usedColor }} />
      <span
        style={{
          width: `${freeCount}%`,
          background: 'var(--muted-foreground)',
          opacity: 0.25,
        }}
      />
      <span
        style={{
          width: `${bufferCount}%`,
          background: 'var(--warning-color)',
          opacity: 0.45,
        }}
      />
    </div>
  );
}

function CategoryRow({
  label,
  tokens,
  contextWindowSize,
  symbolClassName = styles.secondary,
  isOverLimit,
  children,
  compact = false,
  hideRatio = false,
}: {
  label: string;
  tokens: number;
  contextWindowSize: number;
  symbolClassName?: string;
  isOverLimit?: boolean;
  children?: ReactNode;
  compact?: boolean;
  hideRatio?: boolean;
}) {
  const row = (
    <span className={styles.row}>
      {compact && contextWindowSize > 0 && (
        <span
          aria-hidden="true"
          className={styles.bar}
          style={{
            width: `${Math.min(100, (tokens / contextWindowSize) * 100)}%`,
          }}
        />
      )}
      <span
        className={`${styles.symbol} ${symbolClassName}`}
        aria-hidden="true"
      />
      <span className={styles.label}>{label}</span>{' '}
      <span
        className={`${styles.value}${isOverLimit ? ` ${styles.error}` : ''}`}
      >
        {formatTokens(tokens)}{' '}
        {!hideRatio && (
          <span className={styles.ratio}>
            ({formatPercentage(tokens, contextWindowSize)}%)
          </span>
        )}
      </span>
    </span>
  );
  return children ? (
    <details className={styles.disclosure} open={!compact}>
      <summary className={styles.detailSummary}>{row}</summary>
      <div className={styles.detailSection}>{children}</div>
    </details>
  ) : (
    row
  );
}

function DetailHint({
  hint,
  onShowDetail,
}: {
  hint: string;
  onShowDetail?: () => void;
}) {
  const { t } = useI18n();
  return onShowDetail ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={styles.detailCommand}
      onClick={onShowDetail}
    >
      {t('contextUsage.viewDetails')}
    </Button>
  ) : (
    <div className={styles.hint}>{hint}</div>
  );
}

function DetailRow({
  name,
  tokens,
  tokenLabel,
  onOpen,
}: {
  name: string;
  tokens: number;
  tokenLabel: string;
  onOpen?: () => void;
}) {
  const fileStart = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1;
  return (
    <div className={styles.detailRow}>
      <span className={styles.secondary}>{'\u2514'} </span>
      {onOpen ? (
        <button
          type="button"
          className={styles.detailNameButton}
          title={name}
          onClick={onOpen}
          aria-label={name}
        >
          {fileStart > 0 && (
            <span className={styles.directory}>{name.slice(0, fileStart)}</span>
          )}
          <span className={styles.filename}>{name.slice(fileStart)}</span>
        </button>
      ) : (
        <span className={styles.detailName} title={name}>
          {name}
        </span>
      )}
      <span className={styles.value}>
        {formatTokens(tokens)} {tokenLabel}
      </span>
    </div>
  );
}

function McpDetails({
  tools,
  tokenLabel,
}: {
  tools: ContextUsageToolDetail[];
  tokenLabel: string;
}) {
  const groups = new Map<string, ContextUsageToolDetail[]>();
  const other: ContextUsageToolDetail[] = [];
  // Only unambiguous `server__name` IDs are grouped; other names stay flat.
  for (const tool of tools) {
    const [server, name, extra] = tool.name.split('__');
    if (
      !server ||
      !name ||
      extra !== undefined ||
      server.endsWith('_') ||
      name.startsWith('_')
    ) {
      other.push(tool);
      continue;
    }
    const items = groups.get(server) ?? [];
    items.push({ ...tool, name });
    groups.set(server, items);
  }
  return (
    <>
      {Array.from(groups, ([server, items]) => (
        <details key={server}>
          <summary className={styles.server}>
            {server} ·{' '}
            {formatTokens(items.reduce((sum, item) => sum + item.tokens, 0))}{' '}
            {tokenLabel}
          </summary>
          <DetailSection items={items} tokenLabel={tokenLabel} />
        </details>
      ))}
      <DetailSection items={other} tokenLabel={tokenLabel} />
    </>
  );
}

function DetailSection({
  items,
  tokenLabel,
  onOpen,
}: {
  items: readonly (ContextUsageToolDetail | ContextUsageMemoryDetail)[];
  tokenLabel: string;
  onOpen?: (item: ContextUsageMemoryDetail) => void;
}) {
  const sorted = sortByTokens(items);
  if (sorted.length === 0) return null;
  return (
    <>
      {sorted.map((item) => {
        // Only real files (those carrying an absolute path) are openable;
        // synthetic aggregates such as the auto-memory prompt are not.
        const handleOpen =
          onOpen && 'absolutePath' in item && item.absolutePath
            ? () => onOpen(item)
            : undefined;
        const name = 'path' in item ? item.path : item.name;
        return (
          <DetailRow
            key={name}
            name={name}
            tokens={item.tokens}
            tokenLabel={tokenLabel}
            onOpen={handleOpen}
          />
        );
      })}
    </>
  );
}

function SkillsSection({
  skills,
  labels,
}: {
  skills: readonly ContextUsageSkillDetail[];
  labels: {
    bodyLoaded: string;
    tokens: string;
  };
}) {
  const sorted = [...skills].sort((a, b) => {
    if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
    return b.tokens + (b.bodyTokens ?? 0) - (a.tokens + (a.bodyTokens ?? 0));
  });
  if (sorted.length === 0) return null;

  return (
    <>
      {sorted.map((skill) => (
        <div key={skill.name} className={styles.skillBlock}>
          <div className={styles.detailRow}>
            <span className={styles.secondary}>{'\u2514'} </span>
            <span className={styles.detailName} title={skill.name}>
              {skill.name}
            </span>
            <span className={styles.value}>
              {formatTokens(skill.tokens)} {labels.tokens}
            </span>
          </div>
          {skill.loaded && skill.bodyTokens != null && skill.bodyTokens > 0 && (
            <div className={styles.subDetailRow}>
              <span className={styles.secondary}>{'  \u2514'} </span>
              <span className={styles.bodyLoaded}>{labels.bodyLoaded}</span>
              <span className={styles.success}>
                +{formatTokens(skill.bodyTokens)} {labels.tokens}
              </span>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

export function ContextUsageMessage({
  status,
  onShowDetail,
  compact = false,
  onOpenMemoryFile,
}: {
  status: ContextUsageReading;
  /** Run /context detail, exactly like typing it. */
  onShowDetail?: () => void;
  compact?: boolean;
  /** Open a memory file row in a read-only preview. */
  onOpenMemoryFile?: (file: ContextUsageMemoryDetail) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  if (status.unavailable) {
    return (
      <section
        className={`${styles.panel}${compact ? ` ${styles.compact}` : ''}`}
        role={compact ? undefined : 'group'}
        aria-label={compact ? undefined : t('contextUsage.title')}
      >
        {!compact && (
          <div className={styles.header}>
            <div className={styles.title}>{t('contextUsage.title')}</div>
          </div>
        )}
        <div className={styles.secondary}>{t('contextUsage.unavailable')}</div>
      </section>
    );
  }
  const { usage } = status;
  const { breakdown, contextWindowSize } = usage;
  const hasTokenCount = usage.totalTokens > 0;
  const windowUnknown = usage.contextWindowKnown === false;
  const percentage =
    contextWindowSize > 0 ? (usage.totalTokens / contextWindowSize) * 100 : 0;
  const isOverLimit = percentage > 100;
  const bufferPercentage =
    contextWindowSize > 0
      ? ((breakdown.autocompactBuffer ?? 0) / contextWindowSize) * 100
      : 0;

  const categoryProps = {
    contextWindowSize,
    compact,
    symbolClassName: styles.accent,
    hideRatio: windowUnknown,
  };
  const hasDetails = usage.showDetails;
  const reserve = breakdown.autocompactBuffer ?? 0;
  const hasThreshold = compact && reserve > 0 && reserve < contextWindowSize;
  const categories: {
    label: string;
    tokens?: number;
    items?: readonly (ContextUsageToolDetail | ContextUsageMemoryDetail)[];
    skills?: readonly ContextUsageSkillDetail[];
    kind?: 'mcp';
  }[] = [
    { label: t('contextUsage.systemPrompt'), tokens: breakdown.systemPrompt },
    {
      label: t('contextUsage.builtinTools'),
      tokens: breakdown.builtinTools,
      items: usage.builtinTools,
    },
    {
      label: t('contextUsage.mcpTools'),
      tokens: breakdown.mcpTools || undefined,
      items: usage.mcpTools,
      kind: 'mcp',
    },
    {
      label: t('contextUsage.instructionFiles'),
      tokens: breakdown.instructionFiles,
      items: usage.instructionFiles,
    },
    {
      label: t(
        breakdown.instructionFiles === undefined
          ? 'contextUsage.memoryFiles'
          : 'contextUsage.autoMemory',
      ),
      tokens: breakdown.memoryFiles,
      items: usage.memoryFiles,
    },
    {
      label: t('contextUsage.skills'),
      tokens: breakdown.skills,
      skills: usage.skills,
    },
    {
      label: t('contextUsage.startupContext'),
      tokens: breakdown.startupContext || undefined,
    },
    {
      label: t('contextUsage.messages'),
      tokens:
        hasTokenCount || breakdown.messages > 0
          ? breakdown.messages
          : undefined,
    },
  ];
  if (compact) categories.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
  const estimatesFit =
    hasTokenCount &&
    !windowUnknown &&
    categories.reduce((sum, row) => sum + (row.tokens ?? 0), 0) <=
      usage.totalTokens;
  const scale = estimatesFit ? usage.totalTokens : (categories[0].tokens ?? 0);

  return (
    <section
      className={`${styles.panel}${compact ? ` ${styles.compact}` : ''}`}
      role={compact ? undefined : 'group'}
      aria-label={compact ? undefined : t('contextUsage.title')}
      data-collapsed={!compact && collapsed}
    >
      {!compact && (
        <div className={styles.header}>
          <div className={styles.title}>{t('contextUsage.title')}</div>
          <span className={styles.secondary}>{t('contextUsage.snapshot')}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={collapsed ? t('common.expand') : t('common.collapse')}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? (
              <ChevronDownIcon aria-hidden="true" />
            ) : (
              <ChevronUpIcon aria-hidden="true" />
            )}
          </Button>
        </div>
      )}
      <div className={styles.metaLine}>
        <span>
          {t('contextUsage.model')}: {usage.modelName}
        </span>
      </div>
      {!hasTokenCount ? (
        <>
          {/* After /model, /restore or a resume the estimate includes the
              conversation, so the base-overhead captions would be false. */}
          <div className={styles.estimateHint}>
            {breakdown.messages > 0
              ? t('contextUsage.usageEstimatedWithConversation')
              : t('contextUsage.usageUnavailable')}
          </div>
          <div className={styles.sectionTitle}>
            {breakdown.messages > 0
              ? t('contextUsage.estimatedUsage')
              : t('contextUsage.estimatedOverhead')}
          </div>
          {!windowUnknown && (
            <div className={styles.metaLine}>
              {t('contextUsage.contextWindow')}:{' '}
              {formatTokens(contextWindowSize)} {t('contextUsage.tokens')}
            </div>
          )}
        </>
      ) : (
        <>
          <div className={styles.overview}>
            <span className={styles.total}>
              <strong>{formatTokens(usage.totalTokens)}</strong>
              {!windowUnknown && (
                <span className={styles.secondary}>
                  {' '}
                  / {formatTokens(contextWindowSize)} {t('contextUsage.tokens')}
                </span>
              )}
            </span>
            {!windowUnknown && (
              <span
                className={styles.percentage}
                data-level={getContextUsageLevel(percentage)}
              >
                {percentage.toFixed(1)}%
              </span>
            )}
            {!windowUnknown && (
              <span className={styles.remaining}>
                {t(
                  hasThreshold
                    ? 'contextUsage.beforeCompression'
                    : 'contextUsage.remaining',
                )}{' '}
                <strong>
                  {formatTokens(
                    Math.max(
                      0,
                      contextWindowSize -
                        usage.totalTokens -
                        (hasThreshold ? reserve : 0),
                    ),
                  )}
                </strong>
              </span>
            )}
          </div>
          {usage.isEstimated && (
            <div className={styles.estimateHint}>
              {t('contextUsage.estimatedUntilProviderUsage')}
            </div>
          )}
          {isOverLimit && (
            <div className={styles.error}>{t('contextUsage.overLimit')}</div>
          )}
          {!windowUnknown && (
            <ProgressBar
              usedPercentage={Math.min(percentage, 100)}
              bufferPercentage={bufferPercentage}
              markThreshold={hasThreshold}
            />
          )}
          {compact ? (
            (breakdown.cachedTokens ?? 0) > 0 && (
              <span className={styles.secondary}>
                {t('contextUsage.cachedPrefix')}{' '}
                {formatTokens(breakdown.cachedTokens!)}
              </span>
            )
          ) : (
            <>
              <CategoryRow
                {...categoryProps}
                label={t('contextUsage.used')}
                tokens={usage.totalTokens}
                symbolClassName={isOverLimit ? styles.error : styles.accent}
                isOverLimit={isOverLimit}
              />
              {/* Annotation, not a category: the cached prefix spans several categories. */}
              {(breakdown.cachedTokens ?? 0) > 0 && (
                <CategoryRow
                  {...categoryProps}
                  label={t('contextUsage.cachedPrefix')}
                  tokens={breakdown.cachedTokens!}
                  symbolClassName={styles.secondary}
                />
              )}
              {breakdown.freeSpace !== undefined && (
                <CategoryRow
                  {...categoryProps}
                  label={t('contextUsage.free')}
                  tokens={breakdown.freeSpace}
                  symbolClassName={styles.secondary}
                />
              )}
              {breakdown.autocompactBuffer !== undefined && (
                <CategoryRow
                  {...categoryProps}
                  label={t('contextUsage.autocompactBuffer')}
                  tokens={breakdown.autocompactBuffer}
                  symbolClassName={styles.warning}
                />
              )}
            </>
          )}
        </>
      )}
      {import.meta.env.MODE !== 'transcript' &&
      compact &&
      hasDetails &&
      usage.residentSkills?.length ? (
        <div className={styles.detailSection}>
          <div className={styles.sectionTitle}>
            {t('contextUsage.residentSkills')}
          </div>
          {usage.residentSkills.map(({ name, bodyTokens }) => (
            <div
              key={name}
              className="flex items-baseline justify-between gap-2"
            >
              <span className="min-w-0 break-all">{name}</span>
              <span className="shrink-0 tabular-nums">
                ≈{formatTokens(bodyTokens)} {t('contextUsage.tokens')}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <details className={styles.advanced} open>
        <summary className={styles.advancedSummary}>
          {compact ? t('contextUsage.composition') : t('contextUsage.advanced')}
          {compact && estimatesFit && (
            <span className={styles.basis}>{t('contextUsage.ofUsed')}</span>
          )}
        </summary>
        <div className={styles.categories}>
          {categories.map(
            ({ label, tokens, items, skills, kind }) =>
              tokens !== undefined && (
                <CategoryRow
                  key={label}
                  {...categoryProps}
                  label={label}
                  tokens={tokens}
                  contextWindowSize={compact ? scale : contextWindowSize}
                  hideRatio={compact ? !estimatesFit : windowUnknown}
                >
                  {hasDetails && items?.length ? (
                    compact && kind === 'mcp' ? (
                      <McpDetails
                        tools={usage.mcpTools}
                        tokenLabel={t('contextUsage.tokens')}
                      />
                    ) : (
                      <DetailSection
                        items={items}
                        tokenLabel={t('contextUsage.tokens')}
                        onOpen={onOpenMemoryFile}
                      />
                    )
                  ) : hasDetails && skills?.length ? (
                    <SkillsSection
                      skills={skills}
                      labels={{
                        bodyLoaded:
                          import.meta.env.MODE !== 'transcript' && compact
                            ? t('contextUsage.bodyEstimate')
                            : t('contextUsage.bodyLoaded'),
                        tokens: t('contextUsage.tokens'),
                      }}
                    />
                  ) : undefined}
                </CategoryRow>
              ),
          )}
        </div>
      </details>
      {!hasDetails ? (
        <DetailHint
          hint={t('contextUsage.detailHint')}
          onShowDetail={onShowDetail}
        />
      ) : onShowDetail ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={styles.detailCommand}
          onClick={onShowDetail}
        >
          {t('contextUsage.viewCurrent')}
        </Button>
      ) : null}
    </section>
  );
}
