/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';

export function groupInboxCases(
  items: readonly DaemonInboxCase[],
): { key: string; items: DaemonInboxCase[] }[] {
  const latest = new Map<string, DaemonInboxCase>();
  for (const item of items) {
    const identity = JSON.stringify([item.workspaceId, item.id]);
    const previous = latest.get(identity);
    if (!previous || item.revision > previous.revision) {
      latest.set(identity, item);
    }
  }

  const groups = new Map<string, DaemonInboxCase[]>();
  for (const item of latest.values()) {
    const { workspaceId, correlationKey, id } = item;
    const key = JSON.stringify(
      correlationKey?.trim()
        ? [workspaceId, 'correlation', correlationKey]
        : [workspaceId, 'case', id],
    );
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return Array.from(groups, ([key, items]) => ({ key, items }));
}
