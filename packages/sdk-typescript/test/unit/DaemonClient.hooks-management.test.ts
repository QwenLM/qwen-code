/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

function ok(body: Record<string, unknown>) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      }),
  );
}

describe('hooks management client methods', () => {
  it('PATCHes the primary state route with scope and keys', async () => {
    const fetch = ok({ scope: 'user', reloaded: false, requiresRestart: true });
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    const result = await client.updateWorkspaceHooksState(
      { scope: 'user', disable: ['k1', 'k2'], disableAllHooks: false },
      'viewer',
    );
    expect(result).toEqual({
      scope: 'user',
      reloaded: false,
      requiresRestart: true,
    });
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('http://daemon/workspace/hooks/state');
    expect(options.method).toBe('PATCH');
    expect(JSON.parse(String(options.body))).toEqual({
      scope: 'user',
      disable: ['k1', 'k2'],
      disableAllHooks: false,
    });
    expect(new Headers(options.headers).get('authorization')).toBe(
      'Bearer secret',
    );
    expect(new Headers(options.headers).get('x-qwen-client-id')).toBe('viewer');
  });

  it('DELETEs one hook by key on the primary route', async () => {
    const fetch = ok({ scope: 'workspace', hookKey: 'k', reloaded: false });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client.deleteWorkspaceHook({
      scope: 'workspace',
      hookKey: 'k',
      eventName: 'PreToolUse',
    });
    expect(result.reloaded).toBe(false);
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('http://daemon/workspace/hooks');
    expect(options.method).toBe('DELETE');
    expect(JSON.parse(String(options.body))).toEqual({
      scope: 'workspace',
      hookKey: 'k',
      eventName: 'PreToolUse',
    });
  });

  it('targets the exact workspace on the qualified surface and forwards clientId', async () => {
    const fetch = ok({ scope: 'workspace', reloaded: true });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client
      .workspaceByCwd('/work with space')
      .updateWorkspaceHooksState(
        { scope: 'workspace', enable: ['k1'] },
        'viewer-patch',
      );
    await client
      .workspaceByCwd('/work with space')
      .deleteWorkspaceHook(
        { scope: 'workspace', hookKey: 'k1' },
        'viewer-delete',
      );
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe(
      'http://daemon/workspaces/%2Fwork%20with%20space/hooks/state',
    );
    expect(calls[0][1].method).toBe('PATCH');
    expect(new Headers(calls[0][1].headers).get('x-qwen-client-id')).toBe(
      'viewer-patch',
    );
    expect(calls[1][0]).toBe(
      'http://daemon/workspaces/%2Fwork%20with%20space/hooks',
    );
    expect(calls[1][1].method).toBe('DELETE');
    expect(new Headers(calls[1][1].headers).get('x-qwen-client-id')).toBe(
      'viewer-delete',
    );
  });

  it('propagates a scope refusal instead of swallowing it', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: 'scope must be one of: workspace',
            code: 'invalid_scope',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client
        .workspaceByCwd('/work')
        .updateWorkspaceHooksState({ scope: 'user', disableAllHooks: true }),
    ).rejects.toThrow('scope must be one of: workspace');
  });
});
