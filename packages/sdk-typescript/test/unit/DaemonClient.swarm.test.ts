/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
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
        created: false,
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
});
