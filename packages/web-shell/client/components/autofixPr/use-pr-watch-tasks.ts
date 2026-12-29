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
  reloadTasks: () => void;
}

interface TaskSlot {
  tasks?: DaemonScheduledTask[];
  failed: boolean;
  settled: boolean;
}

interface InFlightTaskRead {
  actions: TaskActions;
  workspaceIdsKey: string;
  workspaceEpoch: number;
  reloadAfter: boolean;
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
  for (const id of workspaceIds) {
    const candidateKey = autofixPrWatchesKey(id);
    if (!keys.has(candidateKey)) continue;
    const candidateRoot = lists.get(candidateKey)?.root;
    if (
      cloneRoot === undefined ||
      candidateRoot === undefined ||
      candidateRoot === cloneRoot
    ) {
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
  const workspaceIdsKey = useMemo(
    () => JSON.stringify(workspaceIds.map(autofixPrWatchesKey)),
    [workspaceIds],
  );
  const ids = useMemo(
    () => JSON.parse(workspaceIdsKey) as string[],
    [workspaceIdsKey],
  );
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const workspaceEpochRef = useRef(0);
  const lastWorkspaceKeyRef = useRef(workspaceIdsKey);
  const [state, setState] = useState<{
    actions: TaskActions;
    workspaceIdsKey: string;
    workspaceEpoch: number;
    slots: ReadonlyMap<string, TaskSlot>;
  }>(() => ({
    actions,
    workspaceIdsKey,
    workspaceEpoch: 0,
    slots: new Map(),
  }));
  const [reloadTick, setReloadTick] = useState(0);
  const inFlightRef = useRef(new Map<string, InFlightTaskRead>());
  const mountedRef = useRef(true);
  const lastReloadTickRef = useRef(reloadTick);

  const reloadTasks = useCallback(() => {
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const inFlight = inFlightRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlight.clear();
    };
  }, []);

  useEffect(() => {
    if (lastWorkspaceKeyRef.current !== workspaceIdsKey) {
      lastWorkspaceKeyRef.current = workspaceIdsKey;
      workspaceEpochRef.current += 1;
      setWorkspaceEpoch(workspaceEpochRef.current);
    }
    const epoch = workspaceEpochRef.current;
    const activeKeys = new Set(ids);
    const inFlight = inFlightRef.current;
    const explicitRefresh = reloadTick !== lastReloadTickRef.current;
    lastReloadTickRef.current = reloadTick;
    for (const [key, entry] of [...inFlight]) {
      if (
        !activeKeys.has(key) ||
        entry.actions !== actions ||
        entry.workspaceIdsKey !== workspaceIdsKey ||
        entry.workspaceEpoch !== epoch
      ) {
        inFlight.delete(key);
      }
    }
    const settle = (
      key: string,
      entry: InFlightTaskRead,
      outcome: { ok: true; items: DaemonScheduledTask[] } | { ok: false },
    ) => {
      if (!mountedRef.current) return;
      if (inFlight.get(key) !== entry) return;
      setState((prev) => {
        const sameContext =
          prev.actions === actions &&
          prev.workspaceIdsKey === workspaceIdsKey &&
          prev.workspaceEpoch === epoch;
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
            settled: true,
          });
        }
        return { actions, workspaceIdsKey, workspaceEpoch: epoch, slots };
      });
    };
    const startRead = (key: string) => {
      const entry: InFlightTaskRead = {
        actions,
        workspaceIdsKey,
        workspaceEpoch: epoch,
        reloadAfter: false,
      };
      inFlight.set(key, entry);
      void (async () => {
        try {
          const items = await actions.listScheduledTasks(
            key === '' ? undefined : key,
          );
          settle(key, entry, { ok: true, items });
        } catch {
          settle(key, entry, { ok: false });
        } finally {
          if (inFlight.get(key) === entry) {
            inFlight.delete(key);
            if (
              entry.reloadAfter &&
              mountedRef.current &&
              activeKeys.has(key)
            ) {
              startRead(key);
            }
          }
        }
      })();
    };

    for (const key of ids) {
      const existing = inFlight.get(key);
      if (existing) {
        if (explicitRefresh) existing.reloadAfter = true;
        continue;
      }
      startRead(key);
    }
  }, [actions, ids, lists, reloadTick, workspaceIdsKey]);

  return useMemo(() => {
    const current =
      state.actions === actions &&
      state.workspaceIdsKey === workspaceIdsKey &&
      state.workspaceEpoch === workspaceEpoch
        ? state
        : undefined;
    const tasks = new Map<string, DaemonScheduledTask[]>();
    const failedKeys = new Set<string>();
    const pendingKeys = new Set<string>();
    for (const key of ids) {
      const slot = current?.slots.get(key);
      if (!slot) {
        pendingKeys.add(key);
        continue;
      }
      if (slot.tasks !== undefined) tasks.set(key, slot.tasks);
      if (slot.failed) failedKeys.add(key);
      if (!slot.settled) pendingKeys.add(key);
    }
    return { tasks, failedKeys, pendingKeys, reloadTasks };
  }, [actions, ids, reloadTasks, state, workspaceEpoch, workspaceIdsKey]);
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
    if (!client) {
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
