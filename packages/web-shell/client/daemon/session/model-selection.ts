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

export function readModelBoundary(
  sessionId: string,
  value: unknown,
  previous?: DaemonConnectionState['modelBoundary'],
): DaemonConnectionState['modelBoundary'] {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const { revision, id, modelId, epoch } = record;
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 0
  )
    return undefined;
  if (
    (record['id'] !== undefined &&
      (typeof id !== 'string' || id.length === 0)) ||
    (record['modelId'] !== undefined &&
      (typeof modelId !== 'string' || modelId.length === 0)) ||
    (record['epoch'] !== undefined &&
      (typeof epoch !== 'string' || epoch.length === 0))
  )
    return undefined;
  if (
    previous?.sessionId === sessionId &&
    previous.epoch === epoch &&
    previous.revision >= revision
  )
    return previous;
  return {
    sessionId,
    revision,
    epoch: typeof epoch === 'string' ? epoch : undefined,
    id: typeof id === 'string' ? id : undefined,
    modelId: typeof modelId === 'string' ? modelId : undefined,
  };
}
