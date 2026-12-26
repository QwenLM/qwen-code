/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import type { DaemonConnectionState } from '../daemon/session/types.js';

type QueuedPick = { sessionId: string; id: string; modelId: string };

function readBoundary(
  result: unknown,
): { id: string; modelId?: string } | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const meta = (result as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  const boundary = (meta as { modelBoundary?: unknown }).modelBoundary;
  if (!boundary || typeof boundary !== 'object') return undefined;
  const { id, modelId } = boundary as { id?: unknown; modelId?: unknown };
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return {
    id,
    ...(typeof modelId === 'string' && modelId.length > 0 ? { modelId } : {}),
  };
}

export function useQueuedModelConfirmation(
  connection: Pick<
    DaemonConnectionState,
    'sessionId' | 'currentModel' | 'modelBoundary'
  >,
  onConfirmed: (modelId: string) => void,
) {
  const queuedRef = useRef<QueuedPick | undefined>(undefined);
  const lastModelRef = useRef(connection.currentModel);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const onConfirmedRef = useRef(onConfirmed);
  onConfirmedRef.current = onConfirmed;

  const cancelQueued = useCallback(
    (sessionId: string | undefined, id: string) => {
      const queued = queuedRef.current;
      if (queued && queued.sessionId === sessionId && queued.id === id) {
        queuedRef.current = undefined;
      }
    },
    [],
  );

  const resolve = useCallback(
    (
      sessionId: string | undefined,
      selection: { cancelPending?: string } | undefined,
      result: unknown,
      modelId: string,
    ): boolean => {
      if (sessionId && selection?.cancelPending !== undefined) {
        cancelQueued(sessionId, selection.cancelPending);
        return false;
      }
      const boundary = readBoundary(result);
      if (!sessionId || !boundary) {
        onConfirmedRef.current(modelId);
        return false;
      }
      const targetModelId = boundary.modelId ?? modelId;
      const current = connectionRef.current;
      if (
        current.sessionId === sessionId &&
        current.currentModel === targetModelId
      ) {
        onConfirmedRef.current(targetModelId);
        return true;
      }
      queuedRef.current = {
        sessionId,
        id: boundary.id,
        modelId: targetModelId,
      };
      return true;
    },
    [cancelQueued],
  );

  useEffect(() => {
    const queued = queuedRef.current;
    const previousModel = lastModelRef.current;
    lastModelRef.current = connection.currentModel;
    if (!queued) return;
    if (connection.sessionId !== queued.sessionId) {
      queuedRef.current = undefined;
      return;
    }
    if (connection.currentModel === queued.modelId) {
      queuedRef.current = undefined;
      onConfirmedRef.current(queued.modelId);
      return;
    }
    const boundary = connection.modelBoundary;
    if (
      boundary &&
      boundary.sessionId === queued.sessionId &&
      boundary.id &&
      boundary.id !== queued.id
    ) {
      queuedRef.current = undefined;
      return;
    }
    if (connection.currentModel !== previousModel) {
      queuedRef.current = undefined;
    }
  }, [connection.sessionId, connection.currentModel, connection.modelBoundary]);

  return { resolve };
}
