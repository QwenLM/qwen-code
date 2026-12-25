/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type {
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
} from '../../components/swarm/swarm-types.js';
import { withActionTimeout } from '../timing.js';
import { extractHttpStatus } from './httpErrors.js';

type SwarmCapableSessionClient = DaemonSessionClient & {
  swarm?: (query?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>;
};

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
