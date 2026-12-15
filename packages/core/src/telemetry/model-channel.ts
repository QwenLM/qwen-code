import { createHash } from 'node:crypto';
import { withModelObservationScope } from './model-observation.js';

export function modelChannelKey(
  authType: string,
  model: string,
  endpoint?: string,
  envKey?: string,
) {
  return createHash('sha256')
    .update(JSON.stringify([authType, model, endpoint, envKey]))
    .digest('hex');
}

export type ChannelSample = {
  channelKey: string;
  executionId: string;
  at: number;
  success: boolean;
  ttftMs?: number;
};

export function observeModelChannel<T>(
  sessionId: string,
  channelKey: string,
  emit: (sample: ChannelSample) => void,
  dispatch: () => T,
): T {
  return withModelObservationScope(
    {
      sessionId,
      source: 'main',
      observationFailed: () => {},
      observe({ source, executionId, at, outcome, ttftMs }) {
        if (source !== 'main' || (outcome !== 'success' && outcome !== 'error'))
          return;
        emit({
          channelKey,
          executionId,
          at,
          success: outcome === 'success',
          ...(outcome === 'success' && ttftMs !== undefined ? { ttftMs } : {}),
        });
      },
    },
    dispatch,
  );
}
