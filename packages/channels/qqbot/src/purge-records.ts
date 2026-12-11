const MAX_PURGE_RECORDS = 20;

export function appendPurgeRecord(
  earlier: readonly unknown[],
  channelName: string,
  sessionScope: string,
  routes: readonly unknown[],
): unknown[] {
  const kept: unknown[] = [
    { channelName, purgedAt: new Date().toISOString(), sessionScope, routes },
  ];
  // Sanitized filenames can collide. Only evict records we know belong to
  // this channel; older versions wrote records without a channel name.
  let ownCount = 1;
  for (let i = earlier.length - 1; i >= 0; i--) {
    const record = earlier[i];
    if (
      record !== null &&
      typeof record === 'object' &&
      'channelName' in record &&
      record.channelName === channelName
    ) {
      if (ownCount === MAX_PURGE_RECORDS) continue;
      ownCount++;
    }
    kept.push(record);
  }
  return kept.reverse();
}
