/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useWorkspaceEventSignals } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  SUB_SESSION_TASK_POLL_MS,
  type SubSessionParentCandidate,
  type SubSessionParentTaskSnapshot,
  type SubSessionTaskSnapshots,
} from './sub-sessions-overview-model';

const MAX_CONCURRENT_PARENT_TASK_REQUESTS = 4;

export interface UseSubSessionParentTasksOptions {
  client: Pick<DaemonClient, 'sessionTasks'> | undefined;
  parents: readonly SubSessionParentCandidate[];
  activeParentKeys: ReadonlySet<string>;
  refreshVersion?: number;
  enabled?: boolean;
}

export interface UseSubSessionParentTasksResult {
  snapshots: SubSessionTaskSnapshots;
  unsupported: boolean;
  loading: boolean;
  refresh: () => void;
}

export function useSubSessionParentTasks({
  client,
  parents,
  activeParentKeys,
  refreshVersion = 0,
  enabled = true,
}: UseSubSessionParentTasksOptions): UseSubSessionParentTasksResult {
  const signals = useWorkspaceEventSignals();
  const [snapshots, setSnapshots] = useState<
    Map<string, SubSessionParentTaskSnapshot>
  >(() => new Map());
  const [unsupported, setUnsupported] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);

  const clientRef = useRef(client);
  clientRef.current = client;
  const parentsRef = useRef(parents);
  parentsRef.current = parents;
  const parentsByKeyRef = useRef(
    new Map(parents.map((parent) => [parent.key, parent])),
  );
  parentsByKeyRef.current = new Map(
    parents.map((parent) => [parent.key, parent]),
  );
  const activeParentKeysRef = useRef(activeParentKeys);
  activeParentKeysRef.current = activeParentKeys;
  const snapshotsRef = useRef<
    ReadonlyMap<string, SubSessionParentTaskSnapshot>
  >(new Map());
  snapshotsRef.current = snapshots;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const unsupportedRef = useRef(false);
  const loadedKeysRef = useRef(new Set<string>());
  const inFlightRef = useRef(new Map<string, Promise<void>>());

  const runFetch = useCallback((parent: SubSessionParentCandidate) => {
    const key = parent.key;
    const existing = inFlightRef.current.get(key);
    if (existing) return existing;
    const currentClient = clientRef.current;
    if (!currentClient) return undefined;
    if (typeof currentClient.sessionTasks !== 'function') {
      if (!unsupportedRef.current) {
        unsupportedRef.current = true;
        if (mountedRef.current) setUnsupported(true);
      }
      return undefined;
    }
    if (unsupportedRef.current) return undefined;

    loadedKeysRef.current.add(key);
    setSnapshots((previous) => {
      const next = new Map(previous);
      const prior = previous.get(key);
      next.set(key, {
        state: 'loading',
        ...(prior?.tasks ? { tasks: prior.tasks } : {}),
      });
      return next;
    });

    const promise = (async () => {
      try {
        const response = await currentClient.sessionTasks(
          parent.sessionId,
          undefined,
          {
            includeSubSessions: true,
            includeRemoteSubSessions: true,
          },
        );
        if (!mountedRef.current) return;
        if (response.subSessions === undefined) {
          unsupportedRef.current = true;
          setUnsupported(true);
          setSnapshots((previous) => {
            const next = new Map(previous);
            next.set(key, { state: 'unsupported' });
            return next;
          });
          return;
        }
        setSnapshots((previous) => {
          const next = new Map(previous);
          next.set(key, {
            state: 'ready',
            tasks: response.subSessions ?? [],
            updatedAt: Date.now(),
          });
          return next;
        });
      } catch (error) {
        if (!mountedRef.current) return;
        const message =
          error instanceof Error ? error.message : String(error ?? '');
        setSnapshots((previous) => {
          const next = new Map(previous);
          const prior = previous.get(key);
          next.set(key, {
            state: 'error',
            error: message,
            ...(prior?.tasks ? { tasks: prior.tasks } : {}),
          });
          return next;
        });
      } finally {
        inFlightRef.current.delete(key);
      }
    })();
    inFlightRef.current.set(key, promise);
    return promise;
  }, []);

  const fetchParents = useCallback(
    (list: readonly SubSessionParentCandidate[], force: boolean) => {
      const currentClient = clientRef.current;
      if (!currentClient) return;
      if (typeof currentClient.sessionTasks !== 'function') {
        if (!unsupportedRef.current) {
          unsupportedRef.current = true;
          if (mountedRef.current) setUnsupported(true);
        }
        return;
      }
      if (unsupportedRef.current) return;
      const unique = [
        ...new Map(list.map((item) => [item.key, item])).values(),
      ];
      const targets = unique.filter(
        (parent) => force || !loadedKeysRef.current.has(parent.key),
      );
      const queue = [...targets];
      if (queue.length === 0) return;
      const workerCount = Math.min(
        MAX_CONCURRENT_PARENT_TASK_REQUESTS,
        queue.length,
      );
      for (let index = 0; index < workerCount; index += 1) {
        void (async () => {
          while (queue.length > 0) {
            if (unsupportedRef.current) return;
            const parent = queue.shift();
            if (!parent) return;
            await runFetch(parent);
          }
        })();
      }
    },
    [runFetch],
  );

  const signature = parents
    .map((parent) => parent.key)
    .sort()
    .join('\u0001');
  const refreshMarker = `${refreshVersion}:${localRefresh}`;
  const lastSignatureRef = useRef<string | undefined>(undefined);
  const lastRefreshMarkerRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    const signatureChanged = lastSignatureRef.current !== signature;
    const refreshChanged = lastRefreshMarkerRef.current !== refreshMarker;
    if (!signatureChanged && !refreshChanged) return;
    lastSignatureRef.current = signature;
    lastRefreshMarkerRef.current = refreshMarker;

    if (signatureChanged) {
      const currentKeys = new Set(
        parentsRef.current.map((parent) => parent.key),
      );
      setSnapshots((previous) => {
        let changed = false;
        const next = new Map(previous);
        for (const key of next.keys()) {
          if (!currentKeys.has(key)) {
            next.delete(key);
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      for (const key of [...loadedKeysRef.current]) {
        if (!currentKeys.has(key)) loadedKeysRef.current.delete(key);
      }
    }
    if (parentsRef.current.length > 0) {
      fetchParents(parentsRef.current, refreshChanged);
    }
  }, [enabled, fetchParents, refreshMarker, signature]);

  const versions = signals?.subSessionTaskVersions;
  const versionsRef = useRef<Record<string, number> | undefined>(undefined);
  useEffect(() => {
    if (!enabled || !versions) return;
    if (versionsRef.current === undefined) {
      versionsRef.current = { ...versions };
      return;
    }
    const changedSessionIds = new Set<string>();
    for (const [sessionId, version] of Object.entries(versions)) {
      if ((versionsRef.current[sessionId] ?? 0) !== version) {
        changedSessionIds.add(sessionId);
      }
    }
    versionsRef.current = { ...versions };
    if (changedSessionIds.size === 0) return;
    const changedParents = parentsRef.current.filter((parent) =>
      changedSessionIds.has(parent.sessionId),
    );
    if (changedParents.length > 0) {
      fetchParents(changedParents, true);
    }
  }, [enabled, fetchParents, versions]);

  useEffect(() => {
    if (!enabled) return;
    const refreshActiveParents = () => {
      if (document.hidden) return;
      const activeKeys = new Set(activeParentKeysRef.current);
      for (const [key, snapshot] of snapshotsRef.current) {
        if (snapshot.tasks?.some((task) => task.status === 'running')) {
          activeKeys.add(key);
        }
      }
      const active: SubSessionParentCandidate[] = [];
      for (const key of activeKeys) {
        const parent = parentsByKeyRef.current.get(key);
        if (parent) active.push(parent);
      }
      if (active.length > 0) fetchParents(active, true);
    };
    const timer = window.setInterval(
      refreshActiveParents,
      SUB_SESSION_TASK_POLL_MS,
    );
    const onVisibilityChange = () => {
      if (!document.hidden) refreshActiveParents();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, fetchParents]);

  const refresh = useCallback(() => {
    setLocalRefresh((value) => value + 1);
  }, []);

  const loading =
    !unsupported &&
    parents.some((parent) => {
      const snapshot = snapshots.get(parent.key);
      return !snapshot || snapshot.state === 'loading';
    });

  return { snapshots, unsupported, loading, refresh };
}
