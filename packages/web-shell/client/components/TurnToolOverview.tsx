/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { ACPToolCall } from '../adapters/types';
import { isSubAgentToolCall } from '../adapters/toolClassification';
import { useI18n } from '../i18n';
import type { ChatTarget } from '../trajectory/trajectory-links';
import { Button } from './ui/button';

export const TurnToolJump = createContext<
  ((target: ChatTarget) => void) | undefined
>(undefined);

export function TurnToolOverview({ tools }: { tools: readonly ACPToolCall[] }) {
  const { t } = useI18n();
  const open = useContext(TurnToolJump);
  if (!open) return null;
  const calls = tools.filter((tool) => !tool.parentToolCallId);
  if (
    calls.length < 2 ||
    calls.some(
      (tool) =>
        tool.backgroundResultPending ||
        (tool.status !== 'completed' && tool.status !== 'failed'),
    )
  )
    return null;

  const cancelled: ACPToolCall[] = [];
  const failed: ACPToolCall[] = [];
  for (const tool of calls) {
    const raw = tool.rawOutput;
    // Live background agents can finish as completed with a cancelled result.
    if (
      tool.wasCancelled ||
      (raw &&
        typeof raw === 'object' &&
        'status' in raw &&
        (raw.status === 'cancelled' || raw.status === 'canceled') &&
        isSubAgentToolCall(tool))
    ) {
      cancelled.push(tool);
    } else if (tool.status === 'failed') failed.push(tool);
  }
  const completed = calls.length - failed.length - cancelled.length;

  const link = (tool: ACPToolCall, label: string) => {
    const callId = tool.toolCallId?.trim() || tool.callId.trim();
    const records = tool.sourceRecordIds;
    if (!callId || !records?.some((id) => id.trim()))
      return <span>{label}</span>;
    return (
      <Button
        type="button"
        variant="link"
        size="xs"
        className="h-auto min-h-7 max-w-full px-1 whitespace-normal underline pointer-coarse:min-h-11"
        aria-label={`${t('trajectory.link.open')}: ${label}`}
        onClick={() => open({ callId, records, requireRecords: true })}
      >
        {label}
      </Button>
    );
  };

  return (
    <div
      data-turn-tool-overview=""
      className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums"
    >
      <span>{t('trajectory.summary.scope')}</span>
      {link(
        calls[0]!,
        `${t('trajectory.title')} · ${t('trajectory.summary.tools', { count: calls.length })}`,
      )}
      <span>
        {t('subagent.completed')} {completed}
      </span>
      {failed.length > 0 &&
        link(
          failed[0]!,
          t('trajectory.summary.failed', { count: failed.length }),
        )}
      {cancelled.length > 0 &&
        link(cancelled[0]!, `${t('subagent.cancelled')} ${cancelled.length}`)}
    </div>
  );
}
