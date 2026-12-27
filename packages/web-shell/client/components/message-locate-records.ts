import type { ACPToolCall } from '../adapters/types';
import { toolContainsCallId } from './messages/toolFormatting';
import type { DisplayItem } from './MessageList';
import type { LocateFlashTarget } from './useMessageLocate';

interface RecordOwnedDisplayItem {
  type: string;
  message?: {
    id?: string;
    role?: string;
    sourceRecordIds?: readonly string[];
  };
}

const MESSAGE_SEGMENT_KEY_RE = /(-(?:t|ir|ie)-\d+|-ip)$/;
const HISTORY_PAGE_PREFIX_RE = /^history-page-\d+:/;

export function messageSegmentKey(id: string): string | undefined {
  return MESSAGE_SEGMENT_KEY_RE.exec(id)?.[1];
}

function stripHistoryPagePrefix(id: string): string {
  return id.replace(HISTORY_PAGE_PREFIX_RE, '');
}

export function messageIdMatchesPersistedRecord(
  currentId: string,
  targetId: string,
): boolean {
  if (currentId === targetId || currentId.endsWith(`:${targetId}`)) {
    return true;
  }
  const currentLocal = stripHistoryPagePrefix(currentId);
  const targetLocal = stripHistoryPagePrefix(targetId);
  if (
    currentLocal === targetLocal ||
    currentLocal.endsWith(`:${targetLocal}`)
  ) {
    return true;
  }
  const targetSegment = messageSegmentKey(targetId);
  return (
    targetSegment !== undefined &&
    messageSegmentKey(currentId) === targetSegment
  );
}

interface RecordOwnedMessage {
  id: string;
  role: string;
  sourceRecordIds?: readonly string[];
}

interface PersistedLocateTarget {
  messageId: string;
  records?: readonly string[];
}

export function recordOwnerCount(
  items: readonly RecordOwnedDisplayItem[],
  records: readonly string[],
): number {
  let count = 0;
  for (const item of items) {
    if (
      item.type === 'message' &&
      item.message?.role !== 'tool_group' &&
      item.message?.sourceRecordIds?.some((id) => records.includes(id))
    ) {
      count += 1;
    }
  }
  return count;
}

export function displayMessageItemMatchesLocateTarget(
  message: RecordOwnedMessage,
  target: PersistedLocateTarget,
  items?: readonly RecordOwnedDisplayItem[],
): boolean {
  const records = target.records;
  const ownsRecord = Boolean(
    records?.length &&
      message.sourceRecordIds?.some((id) => records.includes(id)),
  );
  if (message.id === target.messageId && (!records?.length || ownsRecord)) {
    return true;
  }
  if (!ownsRecord) return false;
  if (messageIdMatchesPersistedRecord(message.id, target.messageId)) {
    return true;
  }
  if (messageSegmentKey(target.messageId) !== undefined) return false;
  if (!items || !records?.length) return true;
  const messageOwnerCount = recordOwnerCount(items, records);
  if (message.role === 'tool_group') return messageOwnerCount === 0;
  return messageOwnerCount <= 1;
}

export function findRecordMessageIndex(
  items: readonly RecordOwnedDisplayItem[],
  records: readonly string[],
  targetId?: string,
): number {
  const candidates: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (
      item.type !== 'message' ||
      item.message === undefined ||
      item.message.role === 'tool_group' ||
      !item.message.sourceRecordIds?.some((id) => records.includes(id))
    ) {
      continue;
    }
    if (
      targetId !== undefined &&
      item.message.id !== undefined &&
      messageIdMatchesPersistedRecord(item.message.id, targetId)
    ) {
      return index;
    }
    candidates.push(index);
  }
  if (targetId !== undefined && messageSegmentKey(targetId) !== undefined) {
    return -1;
  }
  return candidates.length === 1 ? candidates[0]! : -1;
}

export function toolNodeMatchesCallId(
  tool: ACPToolCall,
  callId: string,
  records?: readonly string[],
): boolean {
  if (tool.callId === callId) {
    return (
      !records?.length ||
      !tool.sourceRecordIds?.length ||
      tool.sourceRecordIds.some((id) => records.includes(id))
    );
  }
  return (
    tool.subTools?.some((sub) => toolNodeMatchesCallId(sub, callId, records)) ??
    false
  );
}

export function displayItemMatchesLocateTarget(
  item: DisplayItem,
  target: LocateFlashTarget | null,
  items?: readonly DisplayItem[],
): boolean {
  if (!target) return false;
  const callId = target.callId;
  const records = target.records;
  const recordsMatch = (ids?: readonly string[]) =>
    !records?.length || !!ids?.some((id) => records.includes(id));
  const recordsHit = (ids?: readonly string[]) =>
    !!records?.length && !!ids?.some((id) => records.includes(id));
  if (item.type === 'message') {
    if (callId) {
      return (
        item.message.role === 'tool_group' &&
        item.message.tools.some((tool) => toolContainsCallId(tool, callId)) &&
        recordsMatch(item.message.sourceRecordIds)
      );
    }
    return displayMessageItemMatchesLocateTarget(item.message, target, items);
  }
  if (item.type === 'parallel_agents') {
    if (callId) {
      return item.agents.some((agent) =>
        toolNodeMatchesCallId(agent, callId, records),
      );
    }
    return (
      item.agents.some((agent) => recordsHit(agent.sourceRecordIds)) &&
      (!items || !records?.length || recordOwnerCount(items, records) === 0)
    );
  }
  return false;
}
