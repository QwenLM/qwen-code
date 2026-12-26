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

type TaskActions = Pick<DaemonWorkspaceActions, 'listScheduledTasks'>;

export interface PrWatchTasksState {
  tasks: ReadonlyMap<string, DaemonScheduledTask[]>;
  failedKeys: ReadonlySet<string>;
  /** Keys whose first task read for the current workspace set has not settled. */
  pendingKeys: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  reloadTasks: () => void;
}

interface TaskSlot {
  tasks?: DaemonScheduledTask[];
  failed: boolean;
  error?: string;
  settled: boolean;
}

interface InFlightTaskRead {
  actions: TaskActions;
  workspaceIdsKey: string;
}

function cloneSharesTaskKey(
  workspaceKey: string,
  cloneRoot: string | undefined,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  keys: ReadonlySet<string>,
): boolean {
  if (keys.size === 0) return false;
  if (keys.has(workspaceKey)) return true;
  if (!cloneRoot) return false;
  for (const id of workspaceIds) {
    const candidateKey = autofixPrWatchesKey(id);
    if (keys.has(candidateKey) && lists.get(candidateKey)?.root === cloneRoot) {
      return true;
    }
  }
  return false;
}

export function usePrWatchTasks(
  actions: TaskActions,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
): PrWatchTasksState {
  const [state, setState] = useState<{
    actions: TaskActions;
    workspaceIdsKey: string;
    slots: ReadonlyMap<string, TaskSlot>;
  }>(() => ({
    actions,
    workspaceIdsKey: '',
    slots: new Map(),
  }));
  const [reloadTick, setReloadTick] = useState(0);
  const workspaceIdsKey = useMemo(
    () => JSON.stringify(workspaceIds.map(autofixPrWatchesKey)),
    [workspaceIds],
  );
  const ids = useMemo(
    () => JSON.parse(workspaceIdsKey) as string[],
    [workspaceIdsKey],
  );
  const contextRef = useRef({ actions, workspaceIdsKey });
  contextRef.current = { actions, workspaceIdsKey };
  const inFlightRef = useRef(new Map<string, InFlightTaskRead>());
  const mountedRef = useRef(true);
  const epochRef = useRef(0);

  const reloadTasks = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const inFlight = inFlightRef.current;
    mountedRef.current = true;
    epochRef.current += 1;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlight.clear();
    };
  }, []);

  useEffect(() => {
    const epoch = epochRef.current;
    const activeKeys = new Set(ids);
    const inFlight = inFlightRef.current;
    for (const [key, entry] of [...inFlight]) {
      if (
        !activeKeys.has(key) ||
        entry.actions !== actions ||
        entry.workspaceIdsKey !== workspaceIdsKey
      ) {
        inFlight.delete(key);
      }
    }
    const settle = (
      key: string,
      outcome:
        | { ok: true; items: DaemonScheduledTask[] }
        | { ok: false; error: string },
    ) => {
      if (!mountedRef.current || epochRef.current !== epoch) return;
      if (
        contextRef.current.actions !== actions ||
        contextRef.current.workspaceIdsKey !== workspaceIdsKey
      ) {
        return;
      }
      setState((prev) => {
        const sameContext =
          prev.actions === actions && prev.workspaceIdsKey === workspaceIdsKey;
        const slots = new Map(sameContext ? prev.slots : undefined);
        const prior = slots.get(key);
        if (outcome.ok) {
          slots.set(key, {
            tasks: outcome.items,
            failed: false,
            settled: true,
          });
        } else {
          slots.set(key, {
            ...(prior?.tasks !== undefined ? { tasks: prior.tasks } : {}),
            failed: true,
            error: outcome.error,
            settled: true,
          });
        }
        return { actions, workspaceIdsKey, slots };
      });
    };

    for (const key of ids) {
      if (inFlight.has(key)) continue;
      const entry: InFlightTaskRead = { actions, workspaceIdsKey };
      inFlight.set(key, entry);
      void (async () => {
        try {
          const items = await actions.listScheduledTasks(
            key === '' ? undefined : key,
          );
          settle(key, { ok: true, items });
        } catch (err) {
          settle(key, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          if (inFlight.get(key) === entry) inFlight.delete(key);
        }
      })();
    }
  }, [actions, ids, lists, reloadTick, workspaceIdsKey]);

  return useMemo(() => {
    const current =
      state.actions === actions && state.workspaceIdsKey === workspaceIdsKey
        ? state
        : undefined;
    const tasks = new Map<string, DaemonScheduledTask[]>();
    const failedKeys = new Set<string>();
    const pendingKeys = new Set<string>();
    const errors = new Map<string, string>();
    for (const key of ids) {
      const slot = current?.slots.get(key);
      if (!slot) {
        pendingKeys.add(key);
        continue;
      }
      if (slot.tasks !== undefined) tasks.set(key, slot.tasks);
      if (slot.failed) {
        failedKeys.add(key);
        if (slot.error !== undefined) errors.set(key, slot.error);
      }
      if (!slot.settled) pendingKeys.add(key);
    }
    return { tasks, failedKeys, pendingKeys, errors, reloadTasks };
  }, [actions, ids, reloadTasks, state, workspaceIdsKey]);
}

export function isCloneTasksFailed(
  workspaceKey: string,
  cloneRoot: string | undefined,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  failedTaskKeys: ReadonlySet<string>,
): boolean {
  return cloneSharesTaskKey(
    workspaceKey,
    cloneRoot,
    workspaceIds,
    lists,
    failedTaskKeys,
  );
}

export function isCloneTasksPending(
  workspaceKey: string,
  cloneRoot: string | undefined,
  workspaceIds: ReadonlyArray<string | undefined>,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  pendingTaskKeys: ReadonlySet<string>,
): boolean {
  return cloneSharesTaskKey(
    workspaceKey,
    cloneRoot,
    workspaceIds,
    lists,
    pendingTaskKeys,
  );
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
