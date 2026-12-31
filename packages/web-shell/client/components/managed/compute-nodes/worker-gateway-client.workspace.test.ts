/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createWorkerGatewayClient } from './worker-gateway-client';

describe('personal worker workspace actions', () => {
  const id = 'pw_0123456789abcdef';

  it('scopes Git reads and management to the selected workspace', async () => {
    const result = { branch: null, changed: 1, diff: '+example' };
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      return Response.json(url.endsWith('/git') ? result : { ok: true });
    });
    const client = createWorkerGatewayClient({ request });
    const base = `/v1/personal-workers/workspaces/${id}`;
    const signal = new AbortController().signal;
    await expect(client.readWorkspaceGit(id, 'diff', signal)).resolves.toEqual(
      result,
    );
    expect(request.mock.calls[0]?.[1]?.signal).toBe(signal);
    await client.manageWorkspace(
      id,
      {
        operation: 'rename',
        displayName: 'Project',
      },
      signal,
    );
    await client.manageWorkspace(id, { operation: 'remove' }, signal);
    expect(request.mock.calls[1]?.[1]?.signal).toBe(signal);
    expect(request.mock.calls[2]?.[1]?.signal).toBe(signal);
    expect(
      request.mock.calls.map(([path, init]) => [
        path,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [`${base}/git`, { operation: 'diff' }],
      [`${base}/manage`, { operation: 'rename', displayName: 'Project' }],
      [`${base}/manage`, { operation: 'remove' }],
    ]);
  });

  it('rejects missing confirmations, invalid counts and incomplete diffs', async () => {
    const client = createWorkerGatewayClient({
      request: async () => Response.json({ branch: 'main', changed: -1 }),
    });
    await expect(
      client.manageWorkspace(id, { operation: 'remove' }),
    ).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client.readWorkspaceGit(id, 'status')).rejects.toMatchObject({
      code: 'invalid_response',
    });
    const legacy = createWorkerGatewayClient({
      request: async () => Response.json({ branch: 'main', changed: 0 }),
    });
    await expect(legacy.readWorkspaceGit(id, 'diff')).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
});
