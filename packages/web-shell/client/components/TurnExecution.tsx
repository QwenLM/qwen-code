import { memo } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { useI18n } from '../i18n';
import { formatCompletedToolSummary } from './messages/ToolGroup';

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
  const actions = formatCompletedToolSummary(completed, t, false, true);
  return (
    <span data-turn-execution>
      {failed > 0 && (
        <span className="font-medium text-destructive">
          {t('turn.failedCalls', { count: failed })}
        </span>
      )}
      {failed > 0 && actions ? ' · ' : ''}
      {actions || (!failed && t('turn.toolCalls', { count: tools.length }))}
    </span>
  );
});
