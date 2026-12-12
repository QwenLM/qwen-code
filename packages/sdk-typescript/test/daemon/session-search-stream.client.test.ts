/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import { SseFramingError } from '../../src/daemon/sse.js';

type ClientWithRestFetch = DaemonClient & { _fetch: typeof fetch };

const request = { q: 'needle', workspaces: ['/a'], maxResults: 4 } as const;

function setup(response: Response) {
  const client = new DaemonClient({ baseUrl: 'https://d/', token: 'secret' });
  const restFetch = vi
    .spyOn(client as ClientWithRestFetch, '_fetch')
    .mockResolvedValue(response);
  return { client, restFetch };
}

describe('DaemonClient.searchSessionsStream', () => {
  it('parses streamed events from the real client method', async () => {
    const lines = [
      'event: start\ndata: {"v":1,"totalWorkspaces":1,"workspaces":[{"workspaceCwd":"/a"}]}\n\n',
      'event: content_hit\ndata: {"v":1,"workspaceCwd":"/a","session":{"sessionId":"s1","workspaceCwd":"/a"},"snippet":"needle"}\n\n',
      'event: done\ndata: {"v":1}\n\n',
    ].join('');
    const { client } = setup(
      new Response(lines, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
    );
    const events = [];
    for await (const event of client.searchSessionsStream(request)) {
      events.push(event);
    }
    expect(events.map((e) => e.type)).toEqual(['start', 'content_hit', 'done']);
  });

  it.each([
    { status: 404, code: 'route_not_found' },
    { status: 400, code: 'invalid_search_workspaces' },
  ])(
    'maps a %s response to DaemonHttpError preserving status and body',
    async ({ status, code }) => {
      const errorBody = { code, error: 'no native route here' };
      const { client } = setup(Response.json(errorBody, { status }));
      await expect(async () => {
        for await (const _event of client.searchSessionsStream(request)) {
          // unreachable
        }
      }).rejects.toSatisfy((error) => {
        expect(error).toBeInstanceOf(DaemonHttpError);
        expect((error as DaemonHttpError).status).toBe(status);
        expect((error as DaemonHttpError).body).toEqual(errorBody);
        return true;
      });
    },
  );

  it('maps a non-event-stream 200 to SseFramingError', async () => {
    const { client } = setup(Response.json({ type: 'done' }));
    await expect(async () => {
      for await (const _event of client.searchSessionsStream(request)) {
        // unreachable
      }
    }).rejects.toBeInstanceOf(SseFramingError);
  });

  it('forwards AbortSignal to the underlying HTTP request', async () => {
    const { client, restFetch } = setup(
      new Response('event: done\ndata: {"v":1}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const controller = new AbortController();
    for await (const _event of client.searchSessionsStream(request, {
      signal: controller.signal,
    })) {
      // consume the one done event
    }
    expect(restFetch.mock.calls[0][1]?.signal).toBe(controller.signal);
  });
});
