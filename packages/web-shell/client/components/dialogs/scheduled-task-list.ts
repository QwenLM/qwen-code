/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonScheduledTask } from '../../daemon/workspace/types';
import { parseAutofixPrTick } from '../../utils/autofixPrWatches';
import { latestTaskRun, needsTaskAttention } from './scheduled-task-attention';

export const initialFilters = {
  search: '',
  workspace: '',
  schedule: '',
  mode: '',
  feature: '',
  status: 'all' as 'all' | 'enabled' | 'paused' | 'attention',
  sort: 'created',
};

function lastFire(task: DaemonScheduledTask) {
  return Math.max(
    latestTaskRun(task.runs)?.at ?? -Infinity,
    task.gate ? (task.gateStatus?.lastAt ?? -Infinity) : -Infinity,
  );
}

export function selectScheduledTasks(
  tasks: readonly DaemonScheduledTask[],
  filters: typeof initialFilters,
  labels: ReadonlyMap<string, string>,
  primaryCwd?: string,
) {
  const query = filters.search.trim().toLowerCase();
  const counts = { all: 0, enabled: 0, paused: 0, attention: 0 };
  const visible = tasks.filter((task) => {
    const cwd = task.workspaceCwd ?? primaryCwd ?? '';
    if (filters.workspace && filters.workspace !== cwd) return false;
    if (
      filters.schedule &&
      filters.schedule !== (task.recurring ? 'repeat' : 'once')
    )
      return false;
    if (filters.mode && filters.mode !== (task.sessionMode ?? 'persistent'))
      return false;
    if (filters.feature === 'gate' && !task.gate) return false;
    if (filters.feature === 'webhook' && !task.webhook) return false;
    if (
      filters.feature === 'channel' &&
      !((task.deliveries && task.deliveries.length > 0) || task.delivery)
    )
      return false;
    if (query || filters.feature === 'watch') {
      const pr = task.lifecycle?.pr ?? parseAutofixPrTick(task.prompt)?.pr;
      if (filters.feature === 'watch' && !pr) return false;
      if (
        query &&
        ![
          task.name,
          task.prompt,
          cwd,
          labels.get(cwd),
          pr ? `#${pr}` : undefined,
        ].some((value) => value?.toLowerCase().includes(query))
      )
        return false;
    }
    const state = task.enabled ? 'enabled' : 'paused';
    const attention = needsTaskAttention(task);
    counts.all++;
    counts[state]++;
    if (attention) counts.attention++;
    return (
      filters.status === 'all' ||
      filters.status === state ||
      (filters.status === 'attention' && attention)
    );
  });
  visible.sort((a, b) => {
    switch (filters.sort) {
      case 'next': {
        if (a.nextRunAt == null && b.nextRunAt == null) return 0;
        if (a.nextRunAt == null) return 1;
        if (b.nextRunAt == null) return -1;
        return a.nextRunAt === b.nextRunAt
          ? 0
          : a.nextRunAt < b.nextRunAt
            ? -1
            : 1;
      }
      case 'recent': {
        const aFire = lastFire(a);
        const bFire = lastFire(b);
        return aFire === bFire ? 0 : aFire > bFire ? -1 : 1;
      }
      case 'name':
        return (a.name || a.prompt).localeCompare(b.name || b.prompt);
      case 'attention':
        return Number(needsTaskAttention(b)) - Number(needsTaskAttention(a));
      default:
        return b.createdAt - a.createdAt;
    }
  });
  return { visible, counts };
}
