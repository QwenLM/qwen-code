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

function startPendingTimelineChange(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  isOwner: (current?: DaemonConnectionState) => boolean,
  pendingChange: DaemonPendingTimelineChange,
): () => void {
  setConnection((current) =>
    isOwner(current)
      ? { ...current, pendingTimelineChange: pendingChange }
      : current,
  );
  return () => {
    setConnection((current) =>
      current.pendingTimelineChange?.token === pendingChange.token
        ? { ...current, pendingTimelineChange: undefined }
        : current,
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
  const initialModel = connection.currentModel;
  if (!initialModel || initialModel === modelId) return () => {};
  const models = connection.models;
  const previousModelLabel = models?.find(
    (candidate) => candidate.id === initialModel,
  )?.label;
  const modelLabel = models?.find(
    (candidate) => candidate.id === modelId,
  )?.label;
  return startPendingTimelineChange(setConnection, isOwner, {
    kind: 'model',
    sessionId,
    token: ++nextPendingTimelineToken,
    startedAt: Date.now(),
    previousModelId: initialModel,
    ...(previousModelLabel ? { previousModelLabel } : {}),
    modelId,
    ...(modelLabel ? { modelLabel } : {}),
  });
}

export function beginPendingEffortTimelineChange(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  isOwner: (current?: DaemonConnectionState) => boolean,
  connection: DaemonConnectionState,
  sessionId: string,
  value: string,
): () => void {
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
  if (prevEffort === nextEffort) return () => {};
  return startPendingTimelineChange(setConnection, isOwner, {
    kind: 'reasoning_effort',
    sessionId,
    token: ++nextPendingTimelineToken,
    startedAt: Date.now(),
    ...(prevEffort ? { previous: prevEffort } : {}),
    next: nextEffort,
  });
}
