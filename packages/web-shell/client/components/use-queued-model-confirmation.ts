/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import type { DaemonConnectionState } from '../daemon/session/types.js';

type QueuedPick = {
  sessionId: string;
  id: string;
  modelId: string;
  revision: number;
  epoch?: string;
};
const PENDING_CONFIRM_GRACE_MS = 60_000;

function readBoundary(
  result: unknown,
):
  | { id: string; modelId?: string; revision: number; epoch?: string }
  | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const meta = (result as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  const boundary = (meta as { modelBoundary?: unknown }).modelBoundary;
  if (!boundary || typeof boundary !== 'object') return undefined;
  const { id, modelId, revision, epoch } = boundary as {
    id?: unknown;
    modelId?: unknown;
    revision?: unknown;
    epoch?: unknown;
  };
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    return undefined;
  return {
    id,
    revision,
    ...(typeof epoch === 'string' && epoch.length > 0 ? { epoch } : {}),
    ...(typeof modelId === 'string' && modelId.length > 0 ? { modelId } : {}),
  };
}

function cancelledResult(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  const meta = (result as { _meta?: unknown })._meta;
  return (
    typeof meta === 'object' &&
    meta !== null &&
    (meta as { modelBoundaryCancelled?: unknown }).modelBoundaryCancelled ===
      true
  );
}

export function useQueuedModelConfirmation(
  connection: Pick<
    DaemonConnectionState,
    'sessionId' | 'currentModel' | 'modelBoundary'
  >,
  onConfirmed: (modelId: string) => void,
) {
  const queuedRef = useRef<QueuedPick | undefined>(undefined);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastModelRef = useRef(connection.currentModel);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const onConfirmedRef = useRef(onConfirmed);
  onConfirmedRef.current = onConfirmed;

  const clearQueued = useCallback(() => {
    queuedRef.current = undefined;
    if (clearTimerRef.current !== undefined) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = undefined;
    }
  }, []);

  const cancelQueued = useCallback(
    (sessionId: string | undefined, id: string) => {
      const queued = queuedRef.current;
      if (queued && queued.sessionId === sessionId && queued.id === id) {
        clearQueued();
      }
    },
    [clearQueued],
  );

  const resolve = useCallback(
    (
      sessionId: string | undefined,
      selection: { cancelPending?: string } | undefined,
      result: unknown,
      modelId: string,
    ): boolean => {
      if (sessionId && selection?.cancelPending !== undefined) {
        if (cancelledResult(result)) {
          cancelQueued(sessionId, selection.cancelPending);
        }
        return false;
      }
      const boundary = readBoundary(result);
      if (!sessionId || !boundary) {
        clearQueued();
        onConfirmedRef.current(modelId);
        return false;
      }
      const targetModelId = boundary.modelId ?? modelId;
      const current = connectionRef.current;
      if (
        current.sessionId === sessionId &&
        current.currentModel === targetModelId
      ) {
        clearQueued();
        onConfirmedRef.current(targetModelId);
        return true;
      }
      clearQueued();
      queuedRef.current = {
        sessionId,
        id: boundary.id,
        modelId: targetModelId,
        revision: boundary.revision,
        ...(boundary.epoch !== undefined ? { epoch: boundary.epoch } : {}),
      };
      return true;
    },
    [cancelQueued, clearQueued],
  );

  useEffect(
    () => () => {
      if (clearTimerRef.current !== undefined) {
        clearTimeout(clearTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    const queued = queuedRef.current;
    const previousModel = lastModelRef.current;
    lastModelRef.current = connection.currentModel;
    if (!queued) return;
    if (connection.sessionId !== queued.sessionId) {
      clearQueued();
      return;
    }
    if (connection.currentModel === queued.modelId) {
      clearQueued();
      onConfirmedRef.current(queued.modelId);
      return;
    }
    const boundary = connection.modelBoundary;
    if (
      boundary &&
      boundary.sessionId === queued.sessionId &&
      boundary.id === queued.id
    ) {
      if (clearTimerRef.current !== undefined) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = undefined;
      }
      return;
    }
    if (connection.currentModel !== previousModel) {
      clearQueued();
      return;
    }
    if (boundary && boundary.sessionId === queued.sessionId) {
      if (
        boundary.id &&
        boundary.id !== queued.id &&
        (boundary.epoch !== queued.epoch || boundary.revision > queued.revision)
      ) {
        clearQueued();
        return;
      }
    }
    if (
      (!boundary || boundary.sessionId === queued.sessionId) &&
      clearTimerRef.current === undefined
    ) {
      clearTimerRef.current = setTimeout(() => {
        clearTimerRef.current = undefined;
        queuedRef.current = undefined;
      }, PENDING_CONFIRM_GRACE_MS);
    }
  }, [
    connection.sessionId,
    connection.currentModel,
    connection.modelBoundary,
    clearQueued,
  ]);

  return { resolve };
}
