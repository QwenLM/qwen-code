import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import type { EventInboxItem } from './event-inbox-types';
import { groupInboxCases } from './inbox-case-groups';

export type EventInboxAttentionBucket =
  | 'needs_action'
  | 'needs_confirmation'
  | 'in_progress'
  | 'waiting'
  | 'handled';

export const EVENT_INBOX_ATTENTION_BUCKETS: readonly EventInboxAttentionBucket[] =
  ['needs_action', 'needs_confirmation', 'in_progress', 'waiting', 'handled'];

export function classifyEventInboxItem(
  item: Pick<EventInboxItem, 'kind' | 'prAttentionReasons'>,
): EventInboxAttentionBucket {
  if (item.kind === 'pr_attention') {
    const reasons = item.prAttentionReasons;
    if (!reasons) return 'needs_action';
    if (reasons.some((reason) => reason.state === 'action')) {
      return 'needs_action';
    }
    if (reasons.some((reason) => reason.state === 'unknown')) {
      return 'needs_confirmation';
    }
    if (reasons.some((reason) => reason.state === 'waiting')) {
      return 'waiting';
    }
    return 'handled';
  }
  if (
    item.kind === 'permission_requested' ||
    item.kind === 'question_asked' ||
    item.kind === 'turn_errored' ||
    item.kind === 'sub_session_failed' ||
    item.kind === 'daemon_issue' ||
    item.kind === 'pr_ready_to_merge' ||
    item.kind === 'pr_merged_cleanup'
  ) {
    return 'needs_action';
  }
  if (item.kind === 'background_running') return 'in_progress';
  if (item.kind === 'session_idle_resident') return 'waiting';
  return 'handled';
}

export function groupEventInboxItems(
  items: readonly EventInboxItem[],
  options?: { resolved?: boolean },
): { bucket: EventInboxAttentionBucket; items: EventInboxItem[] }[] {
  const groups = new Map<EventInboxAttentionBucket, EventInboxItem[]>();
  for (const item of items) {
    const bucket = options?.resolved ? 'handled' : classifyEventInboxItem(item);
    const group = groups.get(bucket);
    if (group) group.push(item);
    else groups.set(bucket, [item]);
  }
  return EVENT_INBOX_ATTENTION_BUCKETS.flatMap((bucket) => {
    const group = groups.get(bucket);
    return group?.length ? [{ bucket, items: group }] : [];
  });
}

export function countAwaitingUserCaseGroups(
  cases: readonly DaemonInboxCase[],
  countedPrCases?: ReadonlySet<string>,
): number {
  return groupInboxCases(
    cases.filter((item) => item.state === 'awaiting_user'),
  ).filter(({ items }) =>
    items.some(
      (item) =>
        item.decision ||
        !countedPrCases?.has(
          JSON.stringify([item.workspaceId, item.correlationKey]),
        ),
    ),
  ).length;
}

export function selectEventInboxBadgeAttention({
  manualCount,
  awaitingCases = [],
  countedPrCases,
}: {
  manualCount: number;
  countedPrCases?: ReadonlySet<string>;
  awaitingCases?: readonly DaemonInboxCase[];
}): { needsAction: number; needsConfirmation: number; total: number } {
  const needsAction =
    Math.max(0, Math.trunc(manualCount)) +
    countAwaitingUserCaseGroups(awaitingCases, countedPrCases);
  return { needsAction, needsConfirmation: 0, total: needsAction };
}
