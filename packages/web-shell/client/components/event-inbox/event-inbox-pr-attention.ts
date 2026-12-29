import type { EventInboxItem } from './event-inbox-types';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function prAttentionReasonsForDisplay(
  item: EventInboxItem,
  t: Translate,
): string[] {
  if (item.kind !== 'pr_attention') return [];
  const priority = { action: 0, unknown: 1, waiting: 2, cleared: 3 };
  return (item.prAttentionReasons ?? [])
    .filter((reason) => reason.state !== 'cleared')
    .sort((a, b) => priority[a.state] - priority[b.state])
    .map(
      (reason) =>
        `${t(`eventInbox.prAttention.reason.${reason.kind}`)} · ${t(
          `eventInbox.prAttention.state.${reason.state}`,
        )}`,
    );
}
