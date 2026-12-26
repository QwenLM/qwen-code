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
  /** Canonical `host/owner/repo#number` key confirmed by the task's workspace
   * Verify PR link; absent until an unambiguous link identifies the host, and
   * only a confirmed key may merge into a rendered card. */
  fullPrKey?: string;
  task: DaemonScheduledTask;
  workspaceId?: string;
  workspaceCwd?: string;
  /** Friendly workspace label shown on standalone cards, also searchable. */
  workspaceLabel?: string;
}

export interface VerifyLifecycleLinkSource {
  key: string;
  links: ReadonlyArray<{
    kind: string;
    sessionId: string;
    cwd: string;
  }>;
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
  linkSources: ReadonlyArray<VerifyLifecycleLinkSource> = [],
): VerifyLifecycleItem[] {
  const verifyLinks = linkSources.flatMap((source) =>
    source.links
      .filter((link) => link.kind === 'verify')
      .map((link) => ({
        sessionId: link.sessionId,
        cwd: link.cwd,
        groupKey: source.key,
      })),
  );
  const items: VerifyLifecycleItem[] = [];
  workspaceIds.forEach((id, index) => {
    const wsKey = autofixPrWatchesKey(id);
    const wsTasks = tasks.get(wsKey) ?? [];
    const workspaceCwd = operable[index]?.cwd;
    for (const task of wsTasks) {
      if (task.lifecycle?.role !== 'verify') continue;
      // Pause/closed/merged disable the task while keeping their Stop controls.
      if (
        task.enabled === false &&
        task.lifecycle.state !== 'paused' &&
        task.lifecycle.state !== 'closed' &&
        task.lifecycle.state !== 'merged'
      ) {
        continue;
      }
      const repoPrKey = `${task.lifecycle.repo.toLowerCase()}#${task.lifecycle.pr}`;
      let fullPrKey: string | undefined;
      if (task.sessionId) {
        const matchedKeys = new Set<string>();
        for (const link of verifyLinks) {
          if (
            link.sessionId === task.sessionId &&
            stripHostFromCanonicalPrKey(link.groupKey) === repoPrKey &&
            (workspaceCwd === undefined || link.cwd === workspaceCwd)
          ) {
            matchedKeys.add(link.groupKey);
          }
        }
        if (matchedKeys.size === 1) {
          fullPrKey = [...matchedKeys][0];
        }
      }
      items.push({
        key: `${wsKey}:${task.sessionId ?? ''}:${task.id}`,
        repoPrKey,
        ...(fullPrKey ? { fullPrKey } : {}),
        task,
        workspaceId: id,
        workspaceCwd,
      });
    }
  });
  return items;
}

export function partitionVerifyLifecycleItems(
  items: ReadonlyArray<VerifyLifecycleItem>,
  renderedCardKeys: ReadonlySet<string>,
  needle: string,
): PartitionedVerifyLifecycles {
  const byCardKey = new Map<string, VerifyLifecycleItem[]>();
  const standalone: VerifyLifecycleItem[] = [];
  if (items.length === 0) return { byCardKey, standalone };

  const renderedByLower = new Map<string, string>();
  for (const cardKey of renderedCardKeys) {
    renderedByLower.set(cardKey.toLowerCase(), cardKey);
  }

  for (const item of items) {
    const targetCardKey = item.fullPrKey
      ? renderedByLower.get(item.fullPrKey.toLowerCase())
      : undefined;
    if (targetCardKey) {
      const bucket = byCardKey.get(targetCardKey) ?? [];
      bucket.push(item);
      byCardKey.set(targetCardKey, bucket);
      continue;
    }
    const haystack =
      `${item.repoPrKey} ${item.fullPrKey ?? ''} ${item.task.id} ${item.workspaceLabel ?? ''} ${item.workspaceCwd ?? ''} ${item.task.lifecycle?.role ?? 'verify'}`.toLowerCase();
    if (needle && !haystack.includes(needle)) continue;
    standalone.push(item);
  }

  return { byCardKey, standalone };
}
