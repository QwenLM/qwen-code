/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('DaemonSessionClient multiplexed workspace attribution', () => {
  it('carries workspace only for workspace sessions, even when standalone metadata has a directory', async () => {
    const encoder = new TextEncoder();
    const posts: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input);
        const path = new URL(url).pathname;
        if (path === '/capabilities') {
          return jsonResponse(200, {
            v: 1,
            features: ['session_events', 'session_events_multiplex'],
          });
        }
        if (path === '/events/multiplex') {
          const streamId = '00000000-0000-4000-8000-000000000001';
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    v: 1,
                    type: 'mux_ready',
                    data: { streamId, streamToken: 'tok-1' },
                  })}\n\n`,
                ),
              );
            },
          });
          return new Response(body, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'x-qwen-sse-stream-id': streamId,
              'x-qwen-mux-stream-token': 'tok-1',
            },
          });
        }
        if (/^\/events\/multiplex\/[^/]+\/subscriptions$/.test(path)) {
          posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(200, {
            subscriptionId: 'sub-1',
            sessionId: 's-mux',
            streamId: '00000000-0000-4000-8000-000000000001',
          });
        }
        return jsonResponse(200, {});
      },
    ) as unknown as typeof globalThis.fetch;

    for (const sourceType of ['workspace', 'standalone'] as const) {
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: fetchImpl,
        transport: new RestSseTransport('http://daemon', undefined, fetchImpl, {
          idleCloseMs: 0,
        }),
      });
      await client.capabilities();
      const session = new DaemonSessionClient({
        client,
        session: {
          sessionId: 's-mux',
          workspaceCwd: '/work/scoped',
          ...(sourceType === 'standalone'
            ? { sourceType, context: { kind: 'standalone' as const } }
            : {}),
          attached: true,
          clientId: 'client-mux',
        },
      });
      const ctrl = new AbortController();
      for await (const _ of session.events({
        ...{ workspaceCwd: '/foreign' },
        signal: ctrl.signal,
        onEventStreamReady: () => ctrl.abort(),
      })) {
        break;
      }
      client.dispose();
    }

    expect(posts).toHaveLength(2);
    expect(posts[0]!['workspace']).toBe('/work/scoped');
    expect(posts[1]).not.toHaveProperty('workspace');
  });
});
