/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type {
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from '../../components/swarm/swarm-types.js';
import { withActionTimeout } from '../timing.js';
import { extractHttpStatus } from './httpErrors.js';

type SwarmCapableSessionClient = DaemonSessionClient & {
  swarm?: (query?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>;
};

export function parseSwarmUpdatedEvent(
  event: { type: string; data?: unknown },
  expectedSessionId: string,
): { matched: boolean; signal?: SwarmUpdatedSignal } {
  if (event.type !== 'swarm_updated') {
    return { matched: false };
  }
  const payload =
    typeof event.data === 'object' && event.data !== null
      ? (event.data as Record<string, unknown>)
      : undefined;
  const payloadSessionId =
    typeof payload?.['sessionId'] === 'string'
      ? payload['sessionId']
      : undefined;
  if (payloadSessionId && payloadSessionId !== expectedSessionId) {
    return { matched: true };
  }
  const swarmId =
    typeof payload?.['swarmId'] === 'string' ? payload['swarmId'] : undefined;
  const head =
    typeof payload?.['head'] === 'number' ? payload['head'] : undefined;
  const revision =
    typeof payload?.['revision'] === 'number' ? payload['revision'] : undefined;
  return {
    matched: true,
    signal: {
      ...(swarmId ? { swarmId } : {}),
      ...(head !== undefined ? { head } : {}),
      ...(revision !== undefined ? { revision } : {}),
      receivedAt: Date.now(),
    },
  };
}

export function createSwarmSessionActions(sessionRef: {
  current: DaemonSessionClient | undefined;
}) {
  return {
    async getSwarm(query?: SwarmSnapshotQuery): Promise<SwarmSnapshotResponse> {
      const session = sessionRef.current as
        | SwarmCapableSessionClient
        | undefined;
      if (!session || typeof session.swarm !== 'function') {
        return { state: 'not_found', unchanged: false, swarm: null };
      }
      try {
        return await withActionTimeout(
          session.swarm(query),
          'Load swarm timed out',
        );
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 404 || status === 405 || status === 501) {
          return { state: 'not_found', unchanged: false, swarm: null };
        }
        throw error;
      }
    },
  };
}
