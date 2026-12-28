const MAX_PURGE_RECORDS = 20;

export function appendPurgeRecord(
  earlier: readonly unknown[],
  channelName: string,
  workspaceScope: string,
  sessionScope: string,
  routes: readonly unknown[],
): unknown[] {
  const kept: unknown[] = [
    {
      channelName,
      workspaceScope,
      purgedAt: new Date().toISOString(),
      sessionScope,
      routes,
    },
  ];
  // A file can span workspaces and colliding channel names. Never evict
  // legacy records that lack either part of the owner's identity.
  let ownCount = 1;
  for (let i = earlier.length - 1; i >= 0; i--) {
    const record = earlier[i];
    if (
      record !== null &&
      typeof record === 'object' &&
      'channelName' in record &&
      record.channelName === channelName &&
      'workspaceScope' in record &&
      record.workspaceScope === workspaceScope
    ) {
      if (ownCount === MAX_PURGE_RECORDS) continue;
      ownCount++;
    }
    kept.push(record);
  }
  return kept.reverse();
}
