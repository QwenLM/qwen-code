/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { SseFramingError } from '../../src/daemon/sse.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(
  responder: (url: string, init?: RequestInit) => Response,
) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
  }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key] = value;
      });
    }
    calls.push({ url, method: init?.method ?? 'GET', headers });
    return responder(url, init);
  };
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient Swarm API', () => {
  it('pins board, private and stop actions to the displayed Swarm', async () => {
    const bodies: unknown[] = [];
    const { fetch, calls } = recordingFetch((_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, {});
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'coord',
        workspaceCwd: '/ws',
        clientId: 'client-1',
        attached: false,
      },
    });
    const swarmId = 'sw-1';
    await session.postSwarmMessage({ swarmId, text: 'board' });
    await session.sendSwarmDirectMessage({
      swarmId,
      memberName: 'api',
      text: 'private',
    });
    await session.stopSwarm(swarmId);
    await session.stopSwarm();
    expect(bodies).toEqual([
      { swarmId, text: 'board' },
      { swarmId, memberName: 'api', text: 'private' },
      { swarmId },
      {},
    ]);
    expect(
      calls.every((call) => call.headers['x-qwen-client-id'] === 'client-1'),
    ).toBe(true);
  });

  it('reads session Swarm snapshot with optional swarmId, sinceSeq, etag, and rosterKey', async () => {
    const response = {
      state: 'live' as const,
      unchanged: true as const,
      etag: 'etag-2',
      head: 4,
      revision: 5,
      swarmId: 'sw-1',
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, response));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    expect(
      await client.sessionSwarm(
        'session/1',
        {
          swarmId: 'sw-1',
          sinceSeq: 0,
          etag: 'etag-2',
          rosterKey: 'rk-1',
        },
        'client-1',
      ),
    ).toEqual(response);

    const sessionClient = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session/1',
        workspaceCwd: '/ws',
        clientId: 'client-1',
        attached: false,
      },
    });
    expect(await sessionClient.swarm({ swarmId: 'sw-1', sinceSeq: 3 })).toEqual(
      response,
    );

    expect(calls).toMatchObject([
      {
        url: 'http://daemon/session/session%2F1/swarm?swarmId=sw-1&sinceSeq=0&etag=etag-2&rosterKey=rk-1',
        method: 'GET',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
      {
        url: 'http://daemon/session/session%2F1/swarm?swarmId=sw-1&sinceSeq=3',
        method: 'GET',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
    ]);
  });

  it.each([
    jsonResponse(200, {}),
    new Response(null, { headers: { 'content-type': 'text/event-stream' } }),
  ])('rejects invalid Swarm event responses', async (response) => {
    const { fetch } = recordingFetch(() => response);
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sessionSwarmEvents('sess-1').next(),
    ).rejects.toBeInstanceOf(SseFramingError);
  });

  it('parses v=1 swarm_updated frames from GET /session/:id/swarm/events', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            ': connected\n\n' +
              'event: swarm_updated\n' +
              `data: ${JSON.stringify({ v: 1, type: 'swarm_updated', sessionId: 'sess-1', swarmId: 'sw-1', head: 3, revision: 4, reason: 'post_added' })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    const { fetch } = recordingFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const received = [];
    for await (const ev of client.sessionSwarmEvents('sess-1')) {
      received.push(ev);
    }
    expect(received).toEqual([
      {
        type: 'swarm_updated',
        sessionId: 'sess-1',
        swarmId: 'sw-1',
        head: 3,
        revision: 4,
        reason: 'post_added',
      },
    ]);
  });
});
