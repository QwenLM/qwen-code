/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import type { DaemonLogsResponse } from '../../src/daemon/index.js';

const sampleLogs: DaemonLogsResponse = {
  available: true,
  mode: 'stable',
  health: 'ok',
  logPath: '/home/user/.qwen/debug/daemon/daemon.log',
  truncated: false,
  totalMatched: 1,
  returnedCount: 1,
  fileSizeBytes: 128,
  generatedAt: '2026-12-18T00:00:00.000Z',
  entries: [
    {
      timestamp: '2026-12-18T00:00:00.000Z',
      level: 'ERROR',
      message: 'runId=abc pid=123 port=4170 request failed',
      raw: '2026-12-18T00:00:00.000Z [ERROR] [DAEMON] runId=abc pid=123 port=4170 request failed',
    },
  ],
};

function makeClient(reply: unknown, status = 200) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(reply), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const transport: DaemonTransport = {
    type: 'acp-ws',
    supportsReplay: false,
    connected: true,
    fetch: vi.fn().mockRejectedValue(new Error('Logs must use REST')),
    async *subscribeEvents() {},
    dispose: vi.fn(),
  };
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'secret',
    fetch,
    transport,
  });
  return { client, fetch, transport };
}

describe('daemon logs client', () => {
  it('reads logs via authenticated REST with no query string by default and forwards AbortSignal', async () => {
    const { client, fetch, transport } = makeClient(sampleLogs);
    const controller = new AbortController();
    await expect(
      client.getDaemonLogs(undefined, controller.signal),
    ).resolves.toEqual(sampleLogs);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/daemon/logs');
    expect(init?.method).toBeUndefined();
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer secret',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  it('encodes tailLines, level, and search parameters and omits empty search', async () => {
    const { client, fetch } = makeClient(sampleLogs);

    await client.getDaemonLogs({
      tailLines: 150,
      level: 'ERROR',
      search: 'acp/status & timeout=30',
    });
    expect(fetch.mock.calls[0]![0]).toBe(
      'http://daemon/daemon/logs?tailLines=150&level=ERROR&search=acp%2Fstatus+%26+timeout%3D30',
    );

    await client.getDaemonLogs({ search: '' });
    expect(fetch.mock.calls[1]![0]).toBe('http://daemon/daemon/logs');
    client.dispose();
  });

  it.each([
    [400, 'invalid_tail_lines'],
    [403, 'logs_connection_unsupported'],
    [404, 'not_found'],
  ] as const)(
    'preserves HTTP %s %s error details for callers',
    async (status, code) => {
      const { client } = makeClient({ error: code, code }, status);
      const caught = await client.getDaemonLogs().catch((err) => err);
      expect(caught).toBeInstanceOf(DaemonHttpError);
      expect(caught.status).toBe(status);
      expect((caught.body as { code?: string }).code).toBe(code);
      client.dispose();
    },
  );
});
