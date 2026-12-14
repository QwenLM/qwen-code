import { Fragment, memo } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { useI18n } from '../i18n';
import { formatCompletedToolSummaryParts } from './messages/ToolGroup';
import turnCollapseStyles from './TurnCollapseRow.module.css';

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

export const TurnExecution = memo(function TurnExecution({
  tools,
}: {
  tools: ACPToolCall[];
}) {
  const { t } = useI18n();
  const completed: ACPToolCall[] = [];
  let failed = 0;
  for (const tool of tools) {
    if (tool.wasCancelled) continue;
    if (tool.status === 'failed') failed++;
    if (tool.status === 'completed') completed.push(tool);
  }
  const actions = formatCompletedToolSummaryParts(completed, t, false, true);
  const items = [
    ...(failed > 0 ? [t('turn.failedCalls', { count: failed })] : []),
    ...actions,
  ];
  if (items.length === 0) {
    items.push(t('turn.toolCalls', { count: tools.length }));
  }
  return (
    <span data-turn-execution className={turnCollapseStyles.executionGroup}>
      <TurnSummaryItems
        items={items}
        firstItemClassName={
          failed > 0 ? 'font-medium text-destructive' : undefined
        }
      />
    </span>
  );
});
