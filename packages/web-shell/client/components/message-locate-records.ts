interface RecordOwnedDisplayItem {
  type: string;
  message?: {
    id?: string;
    role?: string;
    sourceRecordIds?: readonly string[];
  };
}

export function messageIdMatchesPersistedRecord(
  currentId: string,
  targetId: string,
): boolean {
  return currentId === targetId || currentId.endsWith(`:${targetId}`);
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

export function displayMessageItemMatchesLocateTarget(
  message: RecordOwnedMessage,
  target: PersistedLocateTarget,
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
  return (
    messageIdMatchesPersistedRecord(message.id, target.messageId) ||
    message.role === 'tool_group'
  );
}

export function findRecordMessageIndex(
  items: readonly RecordOwnedDisplayItem[],
  records: readonly string[],
  targetId?: string,
): number {
  let fallback = -1;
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
    if (fallback < 0) fallback = index;
  }
  return fallback;
}
