/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  DaemonAutofixPrWatchList,
  DaemonScheduledTask,
  DaemonWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { autofixPrWatchesKey } from '../../hooks/useAutofixPrWatches';
import { subscribeSessionCatalogWorkspacePages } from '../../session-catalog/session-catalog-store';

export interface PrWatchTasksState {
  tasks: ReadonlyMap<string, DaemonScheduledTask[]>;
  failedKeys: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  reloadTasks: () => void;
}

export function usePrWatchTasks(
  actions: Pick<DaemonWorkspaceActions, 'listScheduledTasks'>,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
): PrWatchTasksState {
  const [state, setState] = useState<{
    actions: Pick<DaemonWorkspaceActions, 'listScheduledTasks'>;
    tasks: ReadonlyMap<string, DaemonScheduledTask[]>;
    failedKeys: ReadonlySet<string>;
    errors: ReadonlyMap<string, string>;
  }>(() => ({
    actions,
    tasks: new Map(),
    failedKeys: new Set(),
    errors: new Map(),
  }));
  const [reloadTick, setReloadTick] = useState(0);
  const seqRef = useRef(0);
  const workspaceIdsKey = useMemo(
    () => JSON.stringify(workspaceIds.map(autofixPrWatchesKey)),
    [workspaceIds],
  );

  const reloadTasks = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const seq = ++seqRef.current;
    const ids = JSON.parse(workspaceIdsKey) as string[];
    void Promise.all(
      ids.map(async (key) => {
        try {
          const items = await actions.listScheduledTasks(
            key === '' ? undefined : key,
          );
          return { key, ok: true as const, items };
        } catch (err) {
          return {
            key,
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    ).then((results) => {
      if (seq !== seqRef.current) return;
      setState((prev) => {
        const canRetain = prev.actions === actions;
        const nextTasks = new Map<string, DaemonScheduledTask[]>();
        const nextFailed = new Set<string>();
        const nextErrors = new Map<string, string>();
        for (const result of results) {
          if (result.ok) {
            nextTasks.set(result.key, result.items);
          } else {
            nextFailed.add(result.key);
            nextErrors.set(result.key, result.error);
            const retained = canRetain ? prev.tasks.get(result.key) : undefined;
            if (retained !== undefined) {
              nextTasks.set(result.key, retained);
            }
          }
        }
        return {
          actions,
          tasks: nextTasks,
          failedKeys: nextFailed,
          errors: nextErrors,
        };
      });
    });
    return () => {
      seqRef.current += 1;
    };
  }, [actions, lists, reloadTick, workspaceIdsKey]);

  return {
    tasks: state.tasks,
    failedKeys: state.failedKeys,
    errors: state.errors,
    reloadTasks,
  };
}

export function isCloneTasksFailed(
  workspaceKey: string,
  cloneRoot: string | undefined,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  failedTaskKeys: ReadonlySet<string>,
): boolean {
  if (failedTaskKeys.size === 0) return false;
  if (failedTaskKeys.has(workspaceKey)) return true;
  if (!cloneRoot) return false;
  for (const id of workspaceIds) {
    const candidateKey = autofixPrWatchesKey(id);
    if (
      failedTaskKeys.has(candidateKey) &&
      lists.get(candidateKey)?.root === cloneRoot
    ) {
      return true;
    }
  }
  return false;
}

export function usePrWatchCatalogVersion(
  client: DaemonClient | null | undefined,
  cwds: ReadonlyArray<string>,
): number {
  const [version, setVersion] = useState(0);
  const cwdsKey = useMemo(
    () => JSON.stringify([...new Set(cwds.filter(Boolean))].sort()),
    [cwds],
  );

  useEffect(() => {
    if (
      !client ||
      typeof subscribeSessionCatalogWorkspacePages !== 'function'
    ) {
      return;
    }
    const uniqueCwds = JSON.parse(cwdsKey) as string[];
    if (uniqueCwds.length === 0) return;
    const unsubscribes = uniqueCwds.map((cwd) =>
      subscribeSessionCatalogWorkspacePages(client, cwd, () => {
        setVersion((n) => n + 1);
      }),
    );
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [client, cwdsKey]);

  return version;
}
