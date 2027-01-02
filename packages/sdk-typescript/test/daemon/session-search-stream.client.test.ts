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

  it.each(['application/json', 'text/plain; note="text/event-stream"'])(
    'rejects a non-SSE 200 response with content type %j',
    async (contentType) => {
      const cancel = vi.fn();
      const { client } = setup(
        new Response(new ReadableStream<Uint8Array>({ cancel }), {
          headers: { 'content-type': contentType },
        }),
      );
      await expect(async () => {
        for await (const _event of client.searchSessionsStream(request)) {
          // unreachable
        }
      }).rejects.toBeInstanceOf(SseFramingError);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('forwards AbortSignal and sourceType to the underlying HTTP request', async () => {
    const { client, restFetch } = setup(
      new Response('event: done\ndata: {"v":1}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const controller = new AbortController();
    for await (const _event of client.searchSessionsStream(
      { ...request, sourceType: 'default' },
      { signal: controller.signal },
    )) {
      // consume the one done event
    }
    expect(restFetch.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(JSON.parse(String(restFetch.mock.calls[0][1]?.body))).toEqual({
      ...request,
      sourceType: 'default',
    });
  });

  it('forwards AbortSignal on workspace and standalone session page methods', async () => {
    const observedSignals: Array<AbortSignal | null | undefined> = [];
    const customFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) {
        return Response.json({
          protocolVersion: 'v1',
          features: ['standalone_sessions_v1'],
        });
      }
      observedSignals.push(init?.signal);
      return Response.json({ sessions: [] });
    }) as unknown as typeof fetch;
    const client = new DaemonClient({
      baseUrl: 'https://d/',
      token: 'secret',
      fetch: customFetch,
    });
    const controller = new AbortController();

    await client.listWorkspaceSessionsPage(
      '/a',
      { pageSize: 50 },
      { signal: controller.signal },
    );
    await client
      .workspaceByCwd('/a')
      .listWorkspaceSessionsPage(
        { pageSize: 50 },
        { signal: controller.signal },
      );
    await client.listStandaloneSessionsPage(
      { pageSize: 50 },
      { signal: controller.signal },
    );

    expect(observedSignals).toHaveLength(3);
    for (const signal of observedSignals) {
      expect(signal?.aborted).toBe(false);
    }
    // Aborting the caller controller must abort every combined request signal.
    controller.abort();
    for (const signal of observedSignals) {
      expect(signal?.aborted).toBe(true);
    }
  });
});
