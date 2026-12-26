/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { autofixPrWatchesKey } from '../../hooks/useAutofixPrWatches';

export interface VerifyLifecycleItem {
  key: string;
  repoPrKey: string;
  task: DaemonScheduledTask;
  workspaceId?: string;
  workspaceCwd?: string;
}

export interface PartitionedVerifyLifecycles {
  byCardKey: ReadonlyMap<string, VerifyLifecycleItem[]>;
  standalone: VerifyLifecycleItem[];
}

export function stripHostFromCanonicalPrKey(key: string): string | null {
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) return null;
  const rest = key.slice(slash + 1);
  if (!rest.includes('/')) return null;
  return rest.toLowerCase();
}

export function collectVerifyLifecycleItems(
  workspaceIds: ReadonlyArray<string | undefined>,
  operable: ReadonlyArray<DaemonWorkspaceCapability>,
  tasks: ReadonlyMap<string, DaemonScheduledTask[]>,
): VerifyLifecycleItem[] {
  const items: VerifyLifecycleItem[] = [];
  workspaceIds.forEach((id, index) => {
    const wsKey = autofixPrWatchesKey(id);
    const wsTasks = tasks.get(wsKey) ?? [];
    for (const task of wsTasks) {
      if (task.lifecycle?.role !== 'verify') continue;
      items.push({
        key: `${wsKey}:${task.sessionId ?? ''}:${task.id}`,
        repoPrKey: `${task.lifecycle.repo.toLowerCase()}#${task.lifecycle.pr}`,
        task,
        workspaceId: id,
        workspaceCwd: operable[index]?.cwd,
      });
    }
  });
  return items;
}

export function partitionVerifyLifecycleItems(
  items: ReadonlyArray<VerifyLifecycleItem>,
  renderedCardKeys: ReadonlySet<string>,
  needle: string,
  includeStandalone: boolean,
): PartitionedVerifyLifecycles {
  const byCardKey = new Map<string, VerifyLifecycleItem[]>();
  const standalone: VerifyLifecycleItem[] = [];
  if (items.length === 0) return { byCardKey, standalone };

  const cardKeysByRepoPr = new Map<string, string[]>();
  for (const cardKey of renderedCardKeys) {
    const repoPr = stripHostFromCanonicalPrKey(cardKey);
    if (!repoPr) continue;
    const list = cardKeysByRepoPr.get(repoPr) ?? [];
    list.push(cardKey);
    cardKeysByRepoPr.set(repoPr, list);
  }

  for (const item of items) {
    const matchedCards = cardKeysByRepoPr.get(item.repoPrKey);
    if (matchedCards && matchedCards.length === 1) {
      const targetCardKey = matchedCards[0]!;
      const bucket = byCardKey.get(targetCardKey) ?? [];
      bucket.push(item);
      byCardKey.set(targetCardKey, bucket);
      continue;
    }
    if (!includeStandalone) continue;
    if (
      needle &&
      !`${item.repoPrKey} ${item.task.id}`.toLowerCase().includes(needle)
    ) {
      continue;
    }
    standalone.push(item);
  }

  return { byCardKey, standalone };
}
