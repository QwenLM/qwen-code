/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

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
  body: string | null;
  signal?: AbortSignal | null;
}

function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? 'GET';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => (headers[k.toLowerCase()] = v));
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const captured: CapturedRequest = {
        url,
        method,
        headers,
        body,
        signal: init?.signal ?? null,
      };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

describe('sub-session prepare and session runtime MCP helpers (#19254)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes enable/disable/ack and session runtime MCP add/remove with client identity', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/sub-session-prepare')) {
        return jsonResponse(200, {
          ok: true,
          enabled: req.method === 'POST',
          ...(req.method === 'DELETE' ? { removed: true } : {}),
        });
      }
      if (req.url.includes('/sub-session-prepare/req-1')) {
        return jsonResponse(200, {
          ok: true,
          acknowledged: true,
          action: 'ready',
        });
      }
      if (req.url.endsWith('/mcp/servers')) {
        return jsonResponse(200, {
          name: 'host-browser',
          sessionId: 'child-1',
          transport: 'stdio',
          replaced: false,
          shadowedSettings: false,
          toolCount: 2,
          originatorClientId: 'client-1',
        });
      }
      return jsonResponse(200, {
        name: 'host-browser',
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'client-1',
      });
    });

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    await expect(
      client.enableSubSessionPrepare('parent-1', { clientId: 'client-1' }),
    ).resolves.toEqual({ ok: true, enabled: true });
    await expect(
      client.addSessionRuntimeMcpServer(
        'child-1',
        { name: 'host-browser', config: { command: 'node' } },
        { clientId: 'client-1' },
      ),
    ).resolves.toMatchObject({ name: 'host-browser', toolCount: 2 });
    await expect(
      client.acknowledgeSubSessionPrepare(
        'parent-1',
        'req-1',
        { action: 'ready' },
        { clientId: 'client-1' },
      ),
    ).resolves.toEqual({ ok: true, acknowledged: true, action: 'ready' });
    await expect(
      client.removeSessionRuntimeMcpServer('child-1', 'host-browser', {
        clientId: 'client-1',
      }),
    ).resolves.toMatchObject({ name: 'host-browser', removed: true });
    await expect(
      client.disableSubSessionPrepare('parent-1', { clientId: 'client-1' }),
    ).resolves.toEqual({ ok: true, enabled: false, removed: true });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://daemon/session/parent-1/sub-session-prepare',
      'POST http://daemon/session/child-1/mcp/servers',
      'POST http://daemon/session/parent-1/sub-session-prepare/req-1',
      'DELETE http://daemon/session/child-1/mcp/servers/host-browser',
      'DELETE http://daemon/session/parent-1/sub-session-prepare',
    ]);
    for (const c of calls) {
      expect(c.headers['x-qwen-client-id']).toBe('client-1');
    }
    expect(JSON.parse(String(calls[0]?.body))).toEqual({});
    expect(JSON.parse(String(calls[1]?.body))).toEqual({
      name: 'host-browser',
      config: { command: 'node' },
    });
    expect(JSON.parse(String(calls[2]?.body))).toEqual({ action: 'ready' });
    expect(calls[3]?.body).toBeNull();
    expect(calls[4]?.body).toBeNull();
  });
});
