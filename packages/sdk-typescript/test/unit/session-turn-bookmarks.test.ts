/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import { turnBookmarkRequest } from '../../src/daemon/session-turn-bookmarks.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function recordingFetch(reply: (req: CapturedRequest) => Response): {
  fetch: typeof globalThis.fetch;
  calls: CapturedRequest[];
} {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach(
          (value, key) => (headers[key.toLowerCase()] = value),
        );
      }
      const captured = { url, method: init?.method ?? 'GET', headers };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

function restTransport(): DaemonTransport {
  return {
    type: 'acp-http',
    supportsReplay: true,
    connected: true,
    fetch: vi.fn(async () => {
      throw new Error('replaceable transport must not be used');
    }),
    async *subscribeEvents() {},
    dispose() {},
  };
}

describe('turnBookmarkRequest', () => {
  it('builds encoded primary and workspace-qualified mutation requests', () => {
    expect(turnBookmarkRequest('PUT', 's/1', 'turn 1', 'client-1')).toEqual([
      '/session/s%2F1/bookmarks/turn%201',
      'PUT /session/:id/bookmarks/:turnId',
      { method: 'PUT', clientId: 'client-1', mode: 'rest' },
    ]);
    expect(
      turnBookmarkRequest('DELETE', 's-1', 'turn-1', undefined, true),
    ).toEqual([
      '/session/s-1/bookmarks/turn-1',
      'DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId',
      { method: 'DELETE', clientId: undefined, mode: 'rest' },
    ]);
  });
});

describe('DaemonClient turn bookmarks', () => {
  it('requests bookmarks through the includeBookmarks query flag', async () => {
    const body = {
      v: 1 as const,
      sessionId: 's-1',
      snapshot: 'snap-1',
      totalTurns: 1,
      start: 0,
      turns: [],
      bookmarks: [],
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.getSessionTurnIndexPage('s-1', {
        limit: 10,
        includeBookmarks: true,
        clientId: 'client-1',
      }),
    ).resolves.toEqual(body);

    expect(calls[0]?.url).toBe(
      'http://daemon/session/s-1/turn-index?limit=10&includeBookmarks=1',
    );
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  it('sends encoded PUT and DELETE requests over direct REST with client identity', async () => {
    const body = { bookmarks: [] };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
    const transport = restTransport();
    const transportFetch = vi.spyOn(transport, 'fetch');
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      transport,
    });

    await expect(
      client.addSessionTurnBookmark('with/slash', 'turn/1', 'client-1'),
    ).resolves.toEqual(body);
    await expect(
      client.removeSessionTurnBookmark('with/slash', 'turn/1', 'client-1'),
    ).resolves.toEqual(body);

    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls).toMatchObject([
      {
        method: 'PUT',
        url: 'http://daemon/session/with%2Fslash/bookmarks/turn%2F1',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
      {
        method: 'DELETE',
        url: 'http://daemon/session/with%2Fslash/bookmarks/turn%2F1',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
    ]);
  });

  it('workspace bookmark mutations use encoded workspace REST and turn-index forwards includeBookmarks', async () => {
    const bookmarkBody = { bookmarks: [] };
    const indexBody = {
      v: 1 as const,
      sessionId: 'session/1',
      snapshot: 'snap',
      totalTurns: 0,
      start: 0,
      turns: [],
      bookmarks: [],
    };
    const { fetch, calls } = recordingFetch((req) =>
      jsonResponse(
        200,
        req.url.includes('/turn-index') ? indexBody : bookmarkBody,
      ),
    );
    const transport = restTransport();
    const transportFetch = vi.spyOn(transport, 'fetch');
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
      transport,
    });
    const workspace = client.workspaceById('workspace/id');

    await expect(
      workspace.addSessionTurnBookmark('session/1', 'turn/1', 'client-1'),
    ).resolves.toEqual(bookmarkBody);
    await expect(
      workspace.removeSessionTurnBookmark('session/1', 'turn/1', 'client-1'),
    ).resolves.toEqual(bookmarkBody);
    await expect(
      workspace.getSessionTurnIndexPage('session/1', {
        limit: 10,
        includeBookmarks: true,
        clientId: 'client-1',
      }),
    ).resolves.toEqual(indexBody);

    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls).toMatchObject([
      {
        method: 'PUT',
        url: 'http://daemon/workspaces/workspace%2Fid/session/session%2F1/bookmarks/turn%2F1',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      },
      {
        method: 'DELETE',
        url: 'http://daemon/workspaces/workspace%2Fid/session/session%2F1/bookmarks/turn%2F1',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      },
      {
        method: 'GET',
        url: 'http://daemon/workspaces/workspace%2Fid/session/session%2F1/turn-index?limit=10&includeBookmarks=1',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      },
    ]);
  });
});
