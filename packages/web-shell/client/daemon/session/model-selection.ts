import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions, DaemonConnectionState } from './types.js';

export function selectSessionModel(
  session: DaemonSessionClient,
  modelId: string,
  selection: NonNullable<Parameters<DaemonSessionActions['setModel']>[1]>,
) {
  return session.client.setSessionModel(
    session.sessionId,
    modelId,
    session.clientId,
    selection.defaultScope
      ? {
          persistDefault: true,
          atTurnBoundary: true,
          defaultScope: selection.defaultScope,
        }
      : {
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
  const { revision, id, modelId, defaultScope, epoch } = value as Record<
    string,
    unknown
  >;
  if (typeof revision !== 'number') return undefined;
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
    defaultScope:
      defaultScope === 'User' || defaultScope === 'Workspace'
        ? defaultScope
        : undefined,
  };
}
