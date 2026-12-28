/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../../adapters/types';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import {
  buildSwarmActivitySignature,
  mergeSwarmSnapshot,
} from './swarm-helpers';
import type {
  SwarmHydratedSnapshot,
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from './swarm-types';

const FALLBACK_POLL_INTERVAL_MS = 4_000;

type StaleReason = 'disconnected' | 'error' | null;

export interface SwarmSnapshotOptions {
  sessionId: string;
  swarmId: string;
  connectionStatus: string;
  messages?: readonly Message[];
  swarmUpdate?: SwarmUpdatedSignal;
  getSwarm: (
    query?: SwarmSnapshotQuery,
    targetSessionId?: string,
  ) => Promise<SwarmSnapshotResponse>;
}

export function useSwarmSnapshot({
  sessionId,
  swarmId,
  connectionStatus,
  getSwarm,
  swarmUpdate,
  messages,
}: SwarmSnapshotOptions) {
  const client = useOptionalWorkspaceRuntime()?.client;
  const [sseUpdate, setSseUpdate] = useState<SwarmUpdatedSignal>();
  const [snapshot, setSnapshot] = useState<SwarmHydratedSnapshot | null>(null);
  const [staleReason, setStaleReason] = useState<StaleReason>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastSeenHead, setLastSeenHead] = useState(0);

  const instanceKey = useMemo(
    () => ({ sessionId, swarmId, client }),
    [sessionId, swarmId, client],
  );
  const instanceKeyRef = useRef<typeof instanceKey | null>(instanceKey);
  const snapshotRef = useRef<SwarmHydratedSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const inFlightRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const isConnected = connectionStatus === 'connected';
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;

  const activitySignature = useMemo(
    () => buildSwarmActivitySignature(messages ?? []),
    [messages],
  );

  useEffect(() => {
    instanceKeyRef.current = instanceKey;
    setSnapshot(null);
    snapshotRef.current = null;
    setStaleReason(isConnectedRef.current ? null : 'disconnected');
    setLoading(isConnectedRef.current);
    setRefreshing(false);
    setLastSeenHead(0);
    inFlightRef.current = false;
    pendingRefetchRef.current = false;
    setSseUpdate(undefined);
    return () => {
      instanceKeyRef.current = null;
    };
  }, [instanceKey]);

  // Subscribe directly to daemon GET /session/:id/swarm/events for instant
  // reactive updates without waiting for fallback polling.
  useEffect(() => {
    if (!isConnected || !sessionId) return;
    if (typeof client?.sessionSwarmEvents !== 'function') return;

    const abort = new AbortController();
    void (async () => {
      try {
        for await (const ev of client.sessionSwarmEvents(sessionId, {
          signal: abort.signal,
        })) {
          if (abort.signal.aborted) break;
          if (ev.swarmId !== swarmId) continue;
          setSseUpdate((prev) => ({
            swarmId: ev.swarmId,
            head: ev.head,
            ...(ev.revision !== undefined ? { revision: ev.revision } : {}),
            receivedAt: Math.max(Date.now(), (prev?.receivedAt ?? 0) + 1),
          }));
        }
      } catch {
        // Fallback polling in SwarmPanel covers transient SSE interruptions
      }
    })();

    return () => {
      abort.abort();
    };
  }, [isConnected, sessionId, swarmId, client]);

  const latestUpdate =
    sseUpdate &&
    (!swarmUpdate || sseUpdate.receivedAt >= swarmUpdate.receivedAt)
      ? sseUpdate
      : swarmUpdate;

  const fetchSwarm = useCallback(
    async (opts?: { forceFull?: boolean }) => {
      if (instanceKeyRef.current !== instanceKey) return;
      if (!isConnectedRef.current) {
        setStaleReason('disconnected');
        setLoading(false);
        return;
      }
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return;
      }
      inFlightRef.current = true;
      pendingRefetchRef.current = false;
      const capturedKey = instanceKey;
      setRefreshing(true);

      const current = snapshotRef.current;
      const query: SwarmSnapshotQuery = {
        swarmId,
        ...(!opts?.forceFull && current
          ? {
              sinceSeq: current.head,
              etag: current.etag,
              rosterKey: current.rosterKey,
            }
          : {}),
      };

      try {
        const response = await getSwarm(query, sessionId);
        if (instanceKeyRef.current !== capturedKey) return;
        if (
          response.state !== 'not_found' &&
          !response.unchanged &&
          (response.swarm.sessionId !== sessionId ||
            response.swarm.swarmId !== swarmId)
        )
          return;
        const next = mergeSwarmSnapshot(current, response);
        if (!current && next) setLastSeenHead(next.head);
        snapshotRef.current = next;
        setSnapshot(next);
        setStaleReason(null);
      } catch {
        if (instanceKeyRef.current !== capturedKey) return;
        // Keep last loaded snapshot visible; surface Reconnecting health state.
        setStaleReason('error');
      } finally {
        if (instanceKeyRef.current === capturedKey) {
          inFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
          if (pendingRefetchRef.current && isConnectedRef.current) {
            pendingRefetchRef.current = false;
            void fetchSwarm();
          }
        }
      }
    },
    [getSwarm, sessionId, swarmId, instanceKey],
  );

  // Preserve last snapshot & switch header pill to Reconnecting on disconnect.
  useEffect(() => {
    if (!isConnected) {
      setStaleReason('disconnected');
      setLoading(false);
    }
  }, [isConnected]);

  // Initial load, automatic catch-up on reconnect, and refresh on chat tool activity.
  useEffect(() => {
    if (!isConnected) return;
    void fetchSwarm();
  }, [activitySignature, fetchSwarm, instanceKey, isConnected]);

  // Reactive SSE `swarm_updated` refresh.
  const relevantUpdateTime =
    latestUpdate && (!latestUpdate.swarmId || latestUpdate.swarmId === swarmId)
      ? latestUpdate.receivedAt
      : 0;
  useEffect(() => {
    if (!isConnected || relevantUpdateTime === 0) return;
    void fetchSwarm();
  }, [fetchSwarm, isConnected, relevantUpdateTime]);

  // Visibility-aware fallback polling: skip ticks while tab is hidden,
  // and immediately catch up when the document becomes visible again.
  useEffect(() => {
    if (!isConnected || snapshot?.state === 'persisted') return;
    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const onVisibilityChange = () => {
      if (isVisible()) {
        void fetchSwarm();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const timer = window.setInterval(() => {
      if (isVisible()) {
        void fetchSwarm();
      }
    }, FALLBACK_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [fetchSwarm, isConnected, snapshot?.state]);

  const connectionHealth =
    snapshot?.state === 'persisted'
      ? 'history'
      : isConnected && staleReason === null
        ? 'live'
        : 'reconnecting';
  return {
    snapshot,
    connectionHealth,
    isConnected,
    loading,
    refreshing,
    staleReason,
    lastSeenHead,
    setLastSeenHead,
    fetchSwarm,
  } as const;
}
