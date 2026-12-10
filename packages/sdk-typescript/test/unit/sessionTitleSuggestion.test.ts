/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient session title suggestion', () => {
  it('calls POST /session/:id/title/suggest with clientId and signal', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse(200, {
          sessionId: 's-1',
          title: 'Fix sidebar rename blur',
        });
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const controller = new AbortController();

    const result = await client.suggestSessionTitle('s-1', {
      clientId: 'client-1',
      signal: controller.signal,
    });

    expect(result).toEqual({
      sessionId: 's-1',
      title: 'Fix sidebar rename blur',
    });
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/title/suggest');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(
      (calls[0]?.init?.headers as Record<string, string>)['X-Qwen-Client-Id'],
    ).toBe('client-1');
  });

  it('calls workspace-qualified POST /workspaces/:workspace/session/:id/title/suggest', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse(200, {
          sessionId: 's-2',
          title: null,
          reason: 'empty_history',
        });
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const result = await client
      .workspaceByCwd('/tmp/ws-b')
      .suggestSessionTitle('s-2');

    expect(result).toEqual({
      sessionId: 's-2',
      title: null,
      reason: 'empty_history',
    });
    expect(calls[0]?.url).toBe(
      'http://daemon/workspaces/%2Ftmp%2Fws-b/session/s-2/title/suggest',
    );
  });

  it('calls POST /standalone/sessions/:id/title/suggest after capability check', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith('/capabilities')) {
          return jsonResponse(200, {
            version: 'v1',
            features: ['standalone_sessions_v1', 'session_title_suggestion'],
          });
        }
        return jsonResponse(200, {
          sessionId: 's-standalone',
          title: 'Summarize standalone chat',
        });
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const result = await client.suggestStandaloneSessionTitle('s-standalone');

    expect(result).toEqual({
      sessionId: 's-standalone',
      title: 'Summarize standalone chat',
    });
    expect(calls[1]?.url).toBe(
      'http://daemon/standalone/sessions/s-standalone/title/suggest',
    );
  });

  it('uses REST fetch directly even when transport is acp-http', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return jsonResponse(200, {
        sessionId: 's-acp',
        title: 'REST fallback under acp-http',
      });
    });
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      transport: 'acp-http',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    const result = await client.suggestSessionTitle('s-acp');

    expect(result).toEqual({
      sessionId: 's-acp',
      title: 'REST fallback under acp-http',
    });
    expect(calls).toEqual(['http://daemon/session/s-acp/title/suggest']);
  });
});
