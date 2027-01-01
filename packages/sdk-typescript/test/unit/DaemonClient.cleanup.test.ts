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
import type {
  DaemonCleanupRunResponse,
  DaemonCleanupStatusResponse,
} from '../../src/daemon/index.js';

const cleanupStatus: DaemonCleanupStatusResponse = {
  categories: ['tool-results', 'updates', 'agent-worktrees'],
  cleanupStatus: {
    enabled: true,
    running: false,
    intervalMs: 24 * 60 * 60 * 1000,
    lastRun: null,
  },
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
    fetch: vi.fn().mockRejectedValue(new Error('Cleanup must use REST')),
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

describe('daemon cleanup client', () => {
  it('reads cleanup status through authenticated REST and forwards the signal', async () => {
    const { client, fetch, transport } = makeClient(cleanupStatus);
    const controller = new AbortController();
    await expect(
      client.getDaemonCleanupStatus(controller.signal),
    ).resolves.toEqual(cleanupStatus);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/daemon/cleanup');
    expect(init?.method).toBeUndefined();
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer secret',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  const report: DaemonCleanupRunResponse['cleanup'] = {
    dryRun: false,
    reason: 'manual',
    startedAt: '2026-12-17T00:00:00.000Z',
    finishedAt: '2026-12-17T00:00:01.000Z',
    durationMs: 1000,
    totalRemoved: 3,
    totalReclaimedBytes: 4096,
    totalErrors: 0,
    categories: [
      {
        category: 'tool-results',
        removed: 3,
        reclaimedBytes: 4096,
        errors: 0,
      },
    ],
  };
  const runResponse: DaemonCleanupRunResponse = {
    cleanup: report,
    cleanupStatus: { ...cleanupStatus.cleanupStatus, running: false },
  };

  it('posts an empty JSON object by default and sends explicit requests verbatim', async () => {
    const { client, fetch } = makeClient(runResponse);
    await expect(client.runDaemonCleanup()).resolves.toEqual(runResponse);
    {
      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe('http://daemon/daemon/cleanup');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('{}');
      expect(new Headers(init?.headers).get('Content-Type')).toBe(
        'application/json',
      );
    }
    await client.runDaemonCleanup({
      dryRun: true,
      categories: ['updates'],
    });
    {
      const [, init] = fetch.mock.calls[1]!;
      expect(JSON.parse(String(init?.body))).toEqual({
        dryRun: true,
        categories: ['updates'],
      });
    }
    client.dispose();
  });

  it.each([
    [403, 'cleanup_connection_unsupported'],
    [409, 'cleanup_in_progress'],
  ] as const)(
    'preserves the HTTP %s %s error code for callers',
    async (status, code) => {
      const { client } = makeClient({ error: code, code }, status);
      const caught = await client.runDaemonCleanup().catch((err) => err);
      expect(caught).toBeInstanceOf(DaemonHttpError);
      expect(caught.status).toBe(status);
      expect((caught.body as { code?: string }).code).toBe(code);
      client.dispose();
    },
  );
});
