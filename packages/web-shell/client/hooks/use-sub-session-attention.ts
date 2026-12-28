/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState } from 'react';
import type { DaemonSessionSubSessionTaskStatus as Task } from '@qwen-code/sdk/daemon';

function version(task: Task) {
  return JSON.stringify([
    task.daemonLink,
    task.sessionId,
    task.id,
    task.startTime,
    task.status,
    task.lostContact === true,
    task.endTime,
  ]);
}

function read(key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    if (Array.isArray(value))
      return new Set(value.filter((v) => typeof v === 'string'));
  } catch {
    // Unavailable or corrupt storage must not suppress reminders.
  }
  return new Set();
}

export function useSubSessionAttention(
  tasks: readonly Task[],
  daemon: string | undefined,
  parent: string | undefined,
) {
  const key = `qwen:sub-session-ack:${JSON.stringify([daemon, parent])}`;
  const [saved, setSaved] = useState<{ key: string; versions: Set<string> }>();
  const versions = useMemo(
    () => (saved?.key === key ? saved.versions : read(key)),
    [key, saved],
  );
  const acknowledged = useMemo(
    () =>
      new Set(
        tasks.filter(
          (task) =>
            (task.status === 'failed' || task.status === 'interrupted') &&
            versions.has(version(task)),
        ),
      ),
    [tasks, versions],
  );
  const acknowledge = useCallback(
    (items: readonly Task[]) => {
      const next = new Set([...versions, ...read(key)]);
      for (const item of items) {
        if (item.status === 'failed' || item.status === 'interrupted')
          next.add(version(item));
      }
      setSaved({ key, versions: next });
      try {
        window.localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Keep the current view usable when persistence is blocked.
      }
    },
    [key, versions],
  );
  return { acknowledged, acknowledge: parent ? acknowledge : undefined };
}
