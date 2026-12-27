/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient hooks includeHealth query forwarding', () => {
  it('appends ?includeHealth=true only when requested on workspace, qualified workspace, and session hooks', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return jsonResponse({ v: 1, hooks: [] });
    });

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.workspaceHooks();
    await client.workspaceHooks({ includeHealth: false });
    await client.workspaceHooks({ includeHealth: true });

    await client.sessionHooks('sess-1');
    await client.sessionHooks('sess-1', { includeHealth: true });

    const wsClient = client.workspaceById('ws-secondary');
    await wsClient.workspaceHooks();
    await wsClient.workspaceHooks({ includeHealth: true });

    expect(requestedUrls).toEqual([
      'http://127.0.0.1:4170/workspace/hooks',
      'http://127.0.0.1:4170/workspace/hooks',
      'http://127.0.0.1:4170/workspace/hooks?includeHealth=true',
      'http://127.0.0.1:4170/session/sess-1/hooks',
      'http://127.0.0.1:4170/session/sess-1/hooks?includeHealth=true',
      'http://127.0.0.1:4170/workspaces/ws-secondary/hooks',
      'http://127.0.0.1:4170/workspaces/ws-secondary/hooks?includeHealth=true',
    ]);
  });
});
