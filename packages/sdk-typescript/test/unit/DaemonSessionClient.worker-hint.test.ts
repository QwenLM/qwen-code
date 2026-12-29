/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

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
}

function recordingFetch(reply: (req: CapturedRequest) => Response) {
  const calls: CapturedRequest[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers,
    };
    calls.push(captured);
    return reply(captured);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('DaemonSessionClient worker role hint', () => {
  it('re-sends the worker hint but not the stale issued id when healing invalid_client_id', async () => {
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? jsonResponse(400, {
              code: 'invalid_client_id',
              error: 'unknown client',
              sessionId: 's-1',
              clientId: 'client-1',
            })
          : jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
      registrationHint: 'qwen-channel-worker:4242',
    });

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    const resumeReq = calls.find((c) => c.url.endsWith('/session/s-1/resume'));
    expect(resumeReq?.headers['x-qwen-client-id']).toBe(
      'qwen-channel-worker:4242',
    );
  });

  it('passes the worker hint on worktree reset and retains it for a later heal', async () => {
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/worktree-reset')) {
        return jsonResponse(200, {
          sessionId: 's-2',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-2/resume')) {
        return jsonResponse(200, {
          sessionId: 's-2',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-3',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-2/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? jsonResponse(400, {
              code: 'invalid_client_id',
              error: 'unknown client',
              sessionId: 's-2',
              clientId: 'client-2',
            })
          : jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const replacement = await DaemonSessionClient.resetWorktree(
      client,
      's-1',
      { workspaceCwd: '/work/a' },
      'qwen-channel-worker:4242',
    );

    expect(calls[0]?.headers['x-qwen-client-id']).toBe(
      'qwen-channel-worker:4242',
    );
    expect(replacement.clientId).toBe('client-2');
    await expect(
      replacement.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    const resumeReq = calls.find((c) => c.url.endsWith('/session/s-2/resume'));
    expect(resumeReq?.headers['x-qwen-client-id']).toBe(
      'qwen-channel-worker:4242',
    );
  });

  it('keeps worktree reset unheadered when no worker hint is supplied', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-2',
        workspaceCwd: '/work/a',
        attached: false,
        state: {},
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await DaemonSessionClient.resetWorktree(client, 's-1', {
      workspaceCwd: '/work/a',
    });
    expect(calls[0]?.headers['x-qwen-client-id']).toBeUndefined();
  });

  it('retains no hint for a non-hint client id', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-2',
        workspaceCwd: '/work/a',
        attached: false,
        state: {},
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await DaemonSessionClient.resetWorktree(
      client,
      's-1',
      {},
      'client_deadbeef',
    );
    expect(calls[0]?.headers['x-qwen-client-id']).toBeUndefined();
  });

  it('ignores a non-hint registrationHint passed directly to the constructor', async () => {
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? jsonResponse(400, {
              code: 'invalid_client_id',
              error: 'unknown client',
              sessionId: 's-1',
              clientId: 'client-1',
            })
          : jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
      registrationHint: 'client_deadbeef',
    });

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    const resumeReq = calls.find((c) => c.url.endsWith('/session/s-1/resume'));
    expect(resumeReq?.headers['x-qwen-client-id']).toBeUndefined();
  });
});
