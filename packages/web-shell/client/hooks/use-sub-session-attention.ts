/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { DaemonSessionSubSessionTaskStatus as Task } from '@qwen-code/sdk/daemon';

function version(task: Task) {
  return JSON.stringify([
    task.daemonLink,
    task.sessionId,
    task.id,
    task.startTime,
    task.status,
    task.endTime,
  ]);
}

function merge(stored: Set<string>, local: Set<string>) {
  return new Set([...stored, ...local]);
}

function getRaw(key: string) {
  try {
    return window.localStorage.getItem(key) ?? '[]';
  } catch {
    // Unavailable storage must not suppress reminders.
    return '[]';
  }
}

function parse(raw: string): Set<string> {
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value))
      return new Set(value.filter((v) => typeof v === 'string'));
  } catch {
    // Corrupt storage must not suppress reminders.
  }
  return new Set();
}

function read(key: string) {
  return parse(getRaw(key));
}

function write(key: string, versions: Set<string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify([...versions]));
  } catch {
    // Keep the current view usable when persistence is blocked.
  }
}

export function useSubSessionAttention(
  tasks: readonly Task[],
  daemon: string | undefined,
  parent: string | undefined,
) {
  const key = `qwen:sub-session-ack:${JSON.stringify([daemon, parent])}`;
  const [saved, setSaved] = useState<{ key: string; versions: Set<string> }>();
  const savedRef = useRef(saved);
  savedRef.current = saved;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const onStorage = (event: StorageEvent) => {
        if (event.key !== key) return;
        const fresh = read(key);
        const local =
          savedRef.current?.key === key ? savedRef.current.versions : undefined;
        const merged = local ? merge(fresh, local) : fresh;
        if (local && merged.size !== local.size) {
          const next = { key, versions: merged };
          savedRef.current = next;
          setSaved(next);
        }
        if (merged.size !== fresh.size) write(key, merged);
        onStoreChange();
      };
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    },
    [key],
  );
  const raw = useSyncExternalStore(subscribe, () => getRaw(key));
  const stored = useMemo(() => parse(raw), [raw]);
  const versions = useMemo(
    () => (saved?.key === key ? merge(stored, saved.versions) : stored),
    [key, saved, stored],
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
      const added = new Set<string>();
      for (const item of items) {
        if (item.status === 'failed' || item.status === 'interrupted')
          added.add(version(item));
      }
      if (added.size === 0) return;
      const local =
        savedRef.current?.key === key ? savedRef.current.versions : undefined;
      const next = merge(
        read(key),
        new Set([...versions, ...(local ?? []), ...added]),
      );
      const nextSaved = { key, versions: next };
      // Track the merged set synchronously so batched acknowledgements keep
      // earlier entries when persistence is unavailable.
      savedRef.current = nextSaved;
      setSaved(nextSaved);
      write(key, next);
    },
    [key, versions],
  );
  return { acknowledged, acknowledge: parent ? acknowledge : undefined };
}
