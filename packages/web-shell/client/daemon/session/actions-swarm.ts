/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionClient,
  DaemonSessionSwarmActivateRequest,
  DaemonSessionSwarmDirectRequest,
  DaemonSessionSwarmDirectResponse,
  DaemonSessionSwarmPostRequest,
  DaemonSessionSwarmPostResponse,
  DaemonSessionSwarmStopResponse,
} from '@qwen-code/sdk/daemon';
import type {
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from '../../components/swarm/swarm-types.js';
import { withActionTimeout } from '../timing.js';
import { extractHttpStatus } from './httpErrors.js';

type SwarmCapableSessionClient = DaemonSessionClient & {
  swarm?: (query?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>;
  activateSwarm?: (
    request?: DaemonSessionSwarmActivateRequest,
  ) => Promise<SwarmSnapshotResponse>;
  stopSwarm?: (swarmId?: string) => Promise<DaemonSessionSwarmStopResponse>;
  postSwarmMessage?: (
    request: DaemonSessionSwarmPostRequest,
  ) => Promise<DaemonSessionSwarmPostResponse>;
  sendSwarmDirectMessage?: (
    request: DaemonSessionSwarmDirectRequest,
  ) => Promise<DaemonSessionSwarmDirectResponse>;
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

    async activateSwarm(
      request?: DaemonSessionSwarmActivateRequest,
    ): Promise<SwarmSnapshotResponse> {
      const session = sessionRef.current as
        | SwarmCapableSessionClient
        | undefined;
      if (!session || typeof session.activateSwarm !== 'function') {
        throw new Error('Swarm activation is not supported by this daemon.');
      }
      return withActionTimeout(
        session.activateSwarm(request),
        'Activate swarm timed out',
      );
    },

    async stopSwarm(swarmId?: string): Promise<DaemonSessionSwarmStopResponse> {
      const session = sessionRef.current as
        | SwarmCapableSessionClient
        | undefined;
      if (!session || typeof session.stopSwarm !== 'function') {
        return { stopped: false };
      }
      return withActionTimeout(
        session.stopSwarm(swarmId),
        'Stop swarm timed out',
      );
    },

    async postSwarmMessage(
      request: DaemonSessionSwarmPostRequest,
    ): Promise<DaemonSessionSwarmPostResponse> {
      const session = sessionRef.current as
        | SwarmCapableSessionClient
        | undefined;
      if (!session || typeof session.postSwarmMessage !== 'function') {
        throw new Error('Swarm board posting is not supported by this daemon.');
      }
      return withActionTimeout(
        session.postSwarmMessage(request),
        'Post swarm message timed out',
      );
    },

    async sendSwarmDirectMessage(
      request: DaemonSessionSwarmDirectRequest,
    ): Promise<DaemonSessionSwarmDirectResponse> {
      const session = sessionRef.current as
        | SwarmCapableSessionClient
        | undefined;
      if (!session || typeof session.sendSwarmDirectMessage !== 'function') {
        throw new Error(
          'Swarm direct messaging is not supported by this daemon.',
        );
      }
      return withActionTimeout(
        session.sendSwarmDirectMessage(request),
        'Send swarm direct message timed out',
      );
    },
  };
}
