/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(reply: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fetch = (async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : null;
    calls.push({ url, method, body });
    return reply(url, init);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('createOrAttachSession worktree baseRef and branch forwarding', () => {
  it('forwards worktree baseRef and branch on POST /session', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 'wt-1',
        workspaceCwd: '/repo',
        attached: false,
        state: {},
        callbackReplay: [],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.createOrAttachSession({
      workspaceCwd: '/repo',
      worktree: {
        slug: 'task',
        baseRef: 'origin/main',
        branch: 'feat/worktree-base',
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://daemon/session');
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({
      cwd: '/repo',
      worktree: {
        slug: 'task',
        baseRef: 'origin/main',
        branch: 'feat/worktree-base',
      },
    });
  });

  it('omits worktree fields when only slug is given', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 'wt-2',
        workspaceCwd: '/repo',
        attached: false,
        state: {},
        callbackReplay: [],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.createOrAttachSession({
      workspaceCwd: '/repo',
      worktree: { slug: 'plain' },
    });

    expect(JSON.parse(calls[0]!.body!)).toMatchObject({
      worktree: { slug: 'plain' },
    });
    expect(JSON.parse(calls[0]!.body!).worktree).toEqual({ slug: 'plain' });
  });
});
