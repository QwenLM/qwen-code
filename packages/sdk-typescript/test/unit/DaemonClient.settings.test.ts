/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';

describe('DaemonClient workspace settings unset', () => {
  it('sends DELETE /workspace/settings with scope, key, and client id', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            key: 'ui.theme',
            scope: 'user',
            unset: true,
            requiresRestart: false,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    const result = await client.unsetWorkspaceSetting('user', 'ui.theme', {
      clientId: 'web-1',
    });

    expect(result).toEqual({
      key: 'ui.theme',
      scope: 'user',
      unset: true,
      requiresRestart: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://daemon/workspace/settings?scope=user&key=ui.theme',
    );
    expect(options.method).toBe('DELETE');
    expect(new Headers(options.headers).get('authorization')).toBe(
      'Bearer secret',
    );
    expect(new Headers(options.headers).get('x-qwen-client-id')).toBe('web-1');
  });

  it('sends DELETE /workspaces/:workspace/settings on workspaceByCwd', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            key: 'worktree.defaultForNewSessions',
            scope: 'workspace',
            unset: true,
            requiresRestart: false,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    const result = await client
      .workspaceByCwd('/work/project a')
      .unsetWorkspaceSetting('workspace', 'worktree.defaultForNewSessions', {
        clientId: 'web-2',
      });

    expect(result).toEqual({
      key: 'worktree.defaultForNewSessions',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://daemon/workspaces/%2Fwork%2Fproject%20a/settings?scope=workspace&key=worktree.defaultForNewSessions',
    );
    expect(options.method).toBe('DELETE');
    expect(new Headers(options.headers).get('x-qwen-client-id')).toBe('web-2');
  });

  it('surfaces DaemonHttpError with status 404/405 for older daemons', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.unsetWorkspaceSetting('workspace', 'ui.theme'),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
    );
  });
});
