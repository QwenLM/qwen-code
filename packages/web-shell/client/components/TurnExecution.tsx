import { memo } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { isSubAgentToolCall } from '../adapters/toolClassification';
import { useI18n } from '../i18n';
import { formatToolGroupSummary } from './messages/ToolGroup';

export const TurnExecution = memo(function TurnExecution({
  tools,
}: {
  tools: ACPToolCall[];
}) {
  const { t } = useI18n();
  const completed: ACPToolCall[] = [];
  let failed = 0;
  let agents = 0;
  for (const tool of tools) {
    if (tool.wasCancelled) continue;
    if (tool.status === 'failed') failed++;
    if (tool.status !== 'completed') continue;
    if (isSubAgentToolCall(tool)) agents++;
    else completed.push(tool);
  }
  const actions = [
    completed.length ? formatToolGroupSummary(completed, t) : '',
    agents ? t('toolGroup.summary.ranAgents', { count: agents }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  if (!actions && !failed) return null;
  return (
    <span data-turn-execution className="basis-full leading-relaxed">
      {failed > 0 && (
        <span className="font-medium text-destructive">
          {t('trajectory.toolFailed')} × {failed}
        </span>
      )}
      {failed > 0 && actions ? ' · ' : ''}
      {actions}
    </span>
  );
});
