/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

interface CapturedRequest {
  url: string;
  method: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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
      const captured = { url, method: init?.method ?? 'GET' };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

const capable = {
  v: 1,
  features: [],
  modelServices: [],
  transports: ['rest'],
  sessionCloseRequireIdle: true,
};

describe('DaemonClient conditional close', () => {
  it('checks sessionCloseRequireIdle then sends requireIdle=true', async () => {
    const { fetch, calls } = recordingFetch(({ url, method }) =>
      url.endsWith('/capabilities') && method === 'GET'
        ? jsonResponse(200, capable)
        : jsonResponse(409, { error: 'busy', code: 'session_busy' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.closeSession('s-1', undefined, { requireIdle: true }),
    ).rejects.toMatchObject({ status: 409 });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET http://daemon/capabilities',
      'DELETE http://daemon/session/s-1?requireIdle=true',
    ]);
  });

  it.each([
    ['missing', { v: 1, features: [], modelServices: [] }],
    [
      'false',
      {
        v: 1,
        features: [],
        modelServices: [],
        sessionCloseRequireIdle: false,
      },
    ],
  ])(
    'refuses requireIdle before DELETE when capability is %s',
    async (_name, capabilities) => {
      const { fetch, calls } = recordingFetch(({ url, method }) =>
        url.endsWith('/capabilities') && method === 'GET'
          ? jsonResponse(200, capabilities)
          : new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.closeSession('s-1', undefined, { requireIdle: true }),
      ).rejects.toMatchObject({ name: 'DaemonCapabilityMissingError' });
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    },
  );

  it.each(['true', 'false', 1, null])(
    'rejects non-boolean requireIdle %s before any request',
    async (value) => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.closeSession('s-1', undefined, {
          requireIdle: value as unknown as boolean,
        }),
      ).rejects.toBeInstanceOf(TypeError);
      expect(calls).toEqual([]);
    },
  );

  it('refuses requireIdle before DELETE when capabilities cannot be read', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(500, { error: 'offline' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.closeSession('s-1', undefined, { requireIdle: true }),
    ).rejects.toMatchObject({ status: 500 });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});
