/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { discardResponseBody } from './client-utils.js';
import { parseNamedSseStream, SseFramingError } from './sse.js';
import type {
  DaemonSessionSwarmQuery,
  DaemonSessionSwarmResponse,
  DaemonSessionSwarmActivateRequest,
  DaemonSessionSwarmStopResponse,
  DaemonSessionSwarmPostRequest,
  DaemonSessionSwarmPostResponse,
  DaemonSessionSwarmDirectRequest,
  DaemonSessionSwarmDirectResponse,
} from './session-swarm-types.js';

export function makeSessionSwarmRequests(
  jsonRequest: <T>(
    path: string,
    label: string,
    options: { method?: string; body?: unknown; clientId?: string },
  ) => Promise<T>,
  fetchEvents: (
    path: string,
    label: string,
    options: { signal?: AbortSignal; clientId?: string },
  ) => Promise<Response>,
) {
  return {
    sessionSwarm(
      sessionId: string,
      query?: DaemonSessionSwarmQuery,
      clientId?: string,
    ): Promise<DaemonSessionSwarmResponse> {
      const params = new URLSearchParams();
      if (query?.swarmId) {
        params.set('swarmId', query.swarmId);
      }
      if (query?.sinceSeq !== undefined) {
        params.set('sinceSeq', String(query.sinceSeq));
      }
      if (query?.etag) {
        params.set('etag', query.etag);
      }
      if (query?.rosterKey) {
        params.set('rosterKey', query.rosterKey);
      }
      const qs = params.toString();
      return jsonRequest<DaemonSessionSwarmResponse>(
        `/session/${encodeURIComponent(sessionId)}/swarm${qs ? `?${qs}` : ''}`,
        'GET /session/:id/swarm',
        { clientId },
      );
    },

    activateSessionSwarm(
      sessionId: string,
      request: DaemonSessionSwarmActivateRequest = {},
      clientId?: string,
    ): Promise<DaemonSessionSwarmResponse> {
      return jsonRequest<DaemonSessionSwarmResponse>(
        `/session/${encodeURIComponent(sessionId)}/swarm/activate`,
        'POST /session/:id/swarm/activate',
        { method: 'POST', body: request, clientId },
      );
    },

    stopSessionSwarm(
      sessionId: string,
      clientId?: string,
      swarmId?: string,
    ): Promise<DaemonSessionSwarmStopResponse> {
      return jsonRequest<DaemonSessionSwarmStopResponse>(
        `/session/${encodeURIComponent(sessionId)}/swarm/stop`,
        'POST /session/:id/swarm/stop',
        { method: 'POST', body: { swarmId }, clientId },
      );
    },

    postSessionSwarmMessage(
      sessionId: string,
      request: DaemonSessionSwarmPostRequest,
      clientId?: string,
    ): Promise<DaemonSessionSwarmPostResponse> {
      return jsonRequest<DaemonSessionSwarmPostResponse>(
        `/session/${encodeURIComponent(sessionId)}/swarm/post`,
        'POST /session/:id/swarm/post',
        { method: 'POST', body: request, clientId },
      );
    },

    sendSessionSwarmDirectMessage(
      sessionId: string,
      request: DaemonSessionSwarmDirectRequest,
      clientId?: string,
    ): Promise<DaemonSessionSwarmDirectResponse> {
      return jsonRequest<DaemonSessionSwarmDirectResponse>(
        `/session/${encodeURIComponent(sessionId)}/swarm/direct`,
        'POST /session/:id/swarm/direct',
        { method: 'POST', body: request, clientId },
      );
    },

    async *sessionSwarmEvents(
      sessionId: string,
      opts: { signal?: AbortSignal; clientId?: string } = {},
    ): AsyncGenerator<{
      type: 'swarm_updated';
      sessionId: string;
      swarmId: string;
      head: number;
      revision?: number;
      reason?: string;
    }> {
      const label = 'GET /session/:id/swarm/events';
      const res = await fetchEvents(
        '/session/' + encodeURIComponent(sessionId) + '/swarm/events',
        label,
        opts,
      );
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.split(';', 1)[0]?.trim() !== 'text/event-stream') {
        void discardResponseBody(res);
        throw new SseFramingError(
          `${label}: expected text/event-stream response, got ${contentType || '(missing)'}`,
        );
      }
      if (!res.body) {
        throw new SseFramingError(`${label}: response body is missing`);
      }
      for await (const frame of parseNamedSseStream(res.body, opts.signal)) {
        if (frame.event !== 'swarm_updated' || !frame.data) continue;
        const parsed = frame.data as {
          type?: string;
          sessionId?: string;
          swarmId?: string;
          head?: number;
          revision?: number;
          reason?: string;
        };
        if (
          typeof parsed.sessionId === 'string' &&
          typeof parsed.swarmId === 'string' &&
          typeof parsed.head === 'number'
        ) {
          yield {
            type: 'swarm_updated',
            sessionId: parsed.sessionId,
            swarmId: parsed.swarmId,
            head: parsed.head,
            ...(typeof parsed.revision === 'number'
              ? { revision: parsed.revision }
              : {}),
            ...(typeof parsed.reason === 'string'
              ? { reason: parsed.reason }
              : {}),
          };
        }
      }
    },
  };
}
