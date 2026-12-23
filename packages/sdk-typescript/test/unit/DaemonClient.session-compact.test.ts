/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonHttpError } from '../../src/daemon/index.js';
import type { DaemonSessionCompactResult } from '../../src/daemon/index.js';

function makeCompactResult(
  overrides: Partial<DaemonSessionCompactResult> = {},
): DaemonSessionCompactResult {
  return {
    v: 1,
    sessionId: 'sess-123',
    status: 'compacted',
    beforeBytes: 204800,
    afterBytes: 64000,
    savedBytes: 140800,
    removedRecords: { attributionSnapshots: 10, redundantReanchors: 2 },
    rewiredParentUuids: 2,
    migratedAttributionSidecar: false,
    ...overrides,
  };
}

describe('DaemonClient.compactSession / WorkspaceDaemonClient.compactSession', () => {
  it('posts POST /session/:id/compact with optional dryRun/workspace/cwd and returns typed result', async () => {
    const payload = makeCompactResult();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payload));
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'tok',
      fetch,
    });

    const controller = new AbortController();
    const result = await client.compactSession('sess/with space', {
      dryRun: true,
      workspace: 'ws-a',
      cwd: '/repo/a',
      clientId: 'cli-1',
      signal: controller.signal,
    });

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/session/sess%2Fwith%20space/compact');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      dryRun: true,
      workspace: 'ws-a',
      cwd: '/repo/a',
    });
    expect((init?.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'cli-1',
    );
    client.dispose();
  });

  it('posts POST /workspaces/:workspace/session/:id/compact via workspaceByCwd', async () => {
    const payload = makeCompactResult({
      sessionId: 'sess-ws',
      status: 'already_compact',
      savedBytes: 0,
      removedRecords: { attributionSnapshots: 0, redundantReanchors: 0 },
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payload));
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
    });

    const result = await client
      .workspaceByCwd('/work/secondary')
      .compactSession('sess-ws', { dryRun: false });

    expect(result).toEqual(payload);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      'http://daemon/workspaces/%2Fwork%2Fsecondary/session/sess-ws/compact',
    );
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ dryRun: false });
    client.dispose();
  });

  it('surfaces DaemonHttpError on 409 session_busy', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json(
        {
          error: 'Session sess-123 is live; close it before compacting',
          code: 'session_busy',
          sessionId: 'sess-123',
        },
        { status: 409 },
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.compactSession('sess-123')).rejects.toMatchObject({
      name: 'DaemonHttpError',
      status: 409,
    });
    client.dispose();
  });

  it('throws DaemonHttpError instance when workspace route fails with 409', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { error: 'busy', code: 'session_busy', sessionId: 'sess-1' },
          { status: 409 },
        ),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    let caught: unknown;
    try {
      await client.workspaceByCwd('/work/a').compactSession('sess-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DaemonHttpError);
    expect((caught as DaemonHttpError).status).toBe(409);
    client.dispose();
  });
});
