interface RecordOwnedDisplayItem {
  type: string;
  message?: {
    role?: string;
    sourceRecordIds?: readonly string[];
  };
}

export function findStandaloneMessageIndexByRecords(
  items: readonly RecordOwnedDisplayItem[],
  records: readonly string[],
): number {
  return items.findIndex(
    (item) =>
      item.type === 'message' &&
      item.message !== undefined &&
      item.message.role !== 'tool_group' &&
      item.message.sourceRecordIds?.some((id) => records.includes(id)),
  );
}
