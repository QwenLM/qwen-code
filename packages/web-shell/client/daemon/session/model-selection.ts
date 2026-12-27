/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions, DaemonConnectionState } from './types.js';

export function selectSessionModel(
  session: DaemonSessionClient,
  modelId: string,
  selection: NonNullable<Parameters<DaemonSessionActions['setModel']>[1]>,
) {
  return session.client.setSessionModel(
    session.sessionId,
    selection.cancelPending !== undefined ? '' : modelId,
    session.clientId,
    {
      persistDefault: false,
      atTurnBoundary: true,
      cancelPending: selection.cancelPending,
    },
  );
}

export function applyQueuedModelBoundaryResult(
  sessionId: string,
  result: unknown,
  selection: { cancelPending?: string } | undefined,
  isOwner: (current: DaemonConnectionState) => boolean,
  setConnection: (
    updater: (current: DaemonConnectionState) => DaemonConnectionState,
  ) => void,
): boolean {
  if (!selection) return false;
  const meta = (
    result as { _meta?: Record<string, unknown> } | null | undefined
  )?._meta;
  const boundary = meta?.['modelBoundary'];
  if (!boundary) return false;
  setConnection((current) => {
    if (!isOwner(current)) return current;
    const next = readModelBoundary(sessionId, boundary, current.modelBoundary);
    return next === undefined ? current : { ...current, modelBoundary: next };
  });
  return true;
}

export function readModelBoundary(
  sessionId: string,
  value: unknown,
  previous?: DaemonConnectionState['modelBoundary'],
): DaemonConnectionState['modelBoundary'] {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const has = (key: string) =>
    Object.prototype.hasOwnProperty.call(record, key);
  const revision = has('revision') ? record['revision'] : undefined;
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    return undefined;
  const hasEpoch = has('epoch');
  const epoch = record['epoch'];
  if (hasEpoch && (typeof epoch !== 'string' || epoch.length === 0))
    return undefined;
  const hasId = has('id');
  const hasModelId = has('modelId');
  if (hasId !== hasModelId) return undefined;
  const id = record['id'];
  const modelId = record['modelId'];
  if (
    hasId &&
    (typeof id !== 'string' ||
      id.length === 0 ||
      typeof modelId !== 'string' ||
      modelId.length === 0)
  )
    return undefined;
  const effectiveEpoch = hasEpoch
    ? (epoch as string)
    : previous?.sessionId === sessionId
      ? previous.epoch
      : undefined;
  if (
    previous?.sessionId === sessionId &&
    previous.epoch === effectiveEpoch &&
    previous.revision >= revision
  )
    return previous;
  return {
    sessionId,
    revision,
    epoch: effectiveEpoch,
    id: hasId ? (id as string) : undefined,
    modelId: hasId ? (modelId as string) : undefined,
  };
}
