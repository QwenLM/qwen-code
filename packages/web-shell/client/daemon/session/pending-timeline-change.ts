/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import type {
  DaemonConnectionState,
  DaemonPendingTimelineChange,
} from './types.js';

let nextPendingTimelineToken = 0;

export function startPendingTimelineChange(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  isOwner: (current?: DaemonConnectionState) => boolean,
  pendingChange: DaemonPendingTimelineChange | undefined,
): () => void {
  if (!pendingChange) return () => {};
  setConnection((current) =>
    isOwner(current)
      ? { ...current, pendingTimelineChange: pendingChange }
      : current,
  );
  return () => {
    setConnection((current) =>
      clearPendingTimelineChangeByToken(current, pendingChange.token),
    );
  };
}

export function beginPendingModelTimelineChange(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  isOwner: (current?: DaemonConnectionState) => boolean,
  connection: DaemonConnectionState,
  sessionId: string,
  modelId: string,
): () => void {
  return startPendingTimelineChange(
    setConnection,
    isOwner,
    buildPendingModelTimelineChange(
      connection,
      sessionId,
      modelId,
      ++nextPendingTimelineToken,
    ),
  );
}

export function beginPendingEffortTimelineChange(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  isOwner: (current?: DaemonConnectionState) => boolean,
  connection: DaemonConnectionState,
  sessionId: string,
  value: string,
): () => void {
  return startPendingTimelineChange(
    setConnection,
    isOwner,
    buildPendingEffortTimelineChange(
      connection,
      sessionId,
      value,
      ++nextPendingTimelineToken,
    ),
  );
}

export function buildPendingModelTimelineChange(
  connection: DaemonConnectionState,
  sessionId: string,
  modelId: string,
  token: number,
): DaemonPendingTimelineChange | undefined {
  const initialModel = connection.currentModel;
  if (!initialModel || initialModel === modelId) return undefined;
  const models = connection.models;
  const previousModelLabel = models?.find(
    (candidate) => candidate.id === initialModel,
  )?.label;
  const modelLabel = models?.find(
    (candidate) => candidate.id === modelId,
  )?.label;
  return {
    kind: 'model',
    sessionId,
    token,
    startedAt: Date.now(),
    previousModelId: initialModel,
    ...(previousModelLabel ? { previousModelLabel } : {}),
    modelId,
    ...(modelLabel ? { modelLabel } : {}),
  };
}

export function buildPendingEffortTimelineChange(
  connection: DaemonConnectionState,
  sessionId: string,
  value: string,
  token: number,
): DaemonPendingTimelineChange | undefined {
  const prevReasoning = connection.reasoning;
  const prevEffort = prevReasoning
    ? !prevReasoning.enabled
      ? 'none'
      : prevReasoning.effort
    : undefined;
  const nextEffort =
    value === 'default' && prevReasoning?.defaultEffort
      ? prevReasoning.defaultEffort
      : value;
  if (prevEffort === nextEffort) return undefined;
  return {
    kind: 'reasoning_effort',
    sessionId,
    token,
    startedAt: Date.now(),
    ...(prevEffort ? { previous: prevEffort } : {}),
    next: nextEffort,
  };
}

export function clearPendingTimelineChangeByToken(
  current: DaemonConnectionState,
  token: number | undefined,
): DaemonConnectionState {
  if (token === undefined || current.pendingTimelineChange?.token !== token) {
    return current;
  }
  return { ...current, pendingTimelineChange: undefined };
}
