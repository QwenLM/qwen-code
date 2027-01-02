/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeSessionSummary } from '../acp-session-bridge.js';

export type CatalogSession = BridgeSessionSummary & { groupSortAt?: string };

export function familySortKeys(
  sessions: CatalogSession[],
  activityTime: (row: CatalogSession) => number,
) {
  const nodes = new Map(
    sessions.map((row) => [
      row.sessionId,
      {
        row,
        remaining: 0,
        key: {
          sessionId: row.sessionId,
          activityTime: activityTime(row),
          familyHeight: 0,
        },
      },
    ]),
  );
  for (const { parentSessionId } of sessions) {
    const parent = parentSessionId && nodes.get(parentSessionId);
    if (parent) parent.remaining++;
  }

  // Peel leaves first. Cycle members never become ready, so their original
  // keys survive and no recursive walk is needed even for deep histories.
  const ready = [...nodes.values()].filter((node) => node.remaining === 0);
  for (const { row, key } of ready) {
    if (key.activityTime > activityTime(row)) {
      row.groupSortAt = new Date(key.activityTime).toISOString();
    }
    const parent = row.parentSessionId && nodes.get(row.parentSessionId);
    if (!parent) continue;
    if (!row.isPinned && key.activityTime >= parent.key.activityTime) {
      parent.key.familyHeight =
        key.activityTime > parent.key.activityTime
          ? key.familyHeight + 1
          : Math.max(parent.key.familyHeight, key.familyHeight + 1);
      parent.key.activityTime = key.activityTime;
    }
    if (--parent.remaining === 0) ready.push(parent);
  }
  return (row: { sessionId: string }) => {
    const node = nodes.get(row.sessionId)!;
    return node.remaining === 0
      ? node.key
      : {
          sessionId: row.sessionId,
          activityTime: activityTime(node.row),
          familyHeight: 0,
        };
  };
}
