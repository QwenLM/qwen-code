/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { sessionTitleHistoryRequest } from '../../src/daemon/titleSuggestionTypes.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const RESULT = {
  sessionId: 's-1',
  current: {
    displayName: 'Current title',
    source: 'manual',
    updatedAt: '2027-01-01T04:10:00.000Z',
  },
  history: [
    {
      displayName: 'Original prompt',
      source: 'prompt',
      updatedAt: '2026-12-31T12:10:00.000Z',
    },
  ],
};

describe('DaemonClient session title history', () => {
  it('builds requests for all three scopes with archive filtering', () => {
    expect(sessionTitleHistoryRequest('primary', 's/1')).toEqual([
      '/session/s%2F1/title/history',
      'GET /session/:id/title/history',
      { mode: 'rest', signal: undefined },
    ]);
    expect(
      sessionTitleHistoryRequest('workspace', 's-1', { archived: false }),
    ).toEqual([
      '/session/s-1/title/history?archived=false',
      'GET /workspaces/:workspace/session/:id/title/history',
      { mode: 'rest', signal: undefined },
    ]);
    expect(
      sessionTitleHistoryRequest('standalone', 's-1', { archived: true }),
    ).toEqual([
      '/standalone/sessions/s-1/title/history?archived=true',
      'GET /standalone/sessions/:id/title/history',
      { mode: 'rest', signal: undefined },
    ]);
  });

  it('calls GET /session/:id/title/history with abort signal', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse(200, RESULT);
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const controller = new AbortController();

    await expect(
      client.getSessionTitleHistory('s-1', { signal: controller.signal }),
    ).resolves.toEqual(RESULT);
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/title/history');
    expect(calls[0]?.init?.method ?? 'GET').toBe('GET');
    const signal = calls[0]?.init?.signal as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    controller.abort();
    expect(signal?.aborted).toBe(true);
  });

  it('calls workspace-qualified GET with archived=false', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse(200, RESULT);
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await expect(
      client
        .workspaceByCwd('/tmp/ws-b')
        .getSessionTitleHistory('s-2', { archived: false }),
    ).resolves.toEqual(RESULT);
    expect(calls[0]?.url).toBe(
      'http://daemon/workspaces/%2Ftmp%2Fws-b/session/s-2/title/history?archived=false',
    );
  });

  it('calls GET /standalone/sessions/:id/title/history after capability check', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith('/capabilities')) {
          return jsonResponse(200, {
            version: 'v1',
            features: ['standalone_sessions_v1'],
          });
        }
        return jsonResponse(200, {
          ...RESULT,
          sessionId: 's-standalone',
        });
      },
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await expect(
      client.getStandaloneSessionTitleHistory('s-standalone', {
        archived: true,
      }),
    ).resolves.toEqual({ ...RESULT, sessionId: 's-standalone' });
    expect(calls[1]?.url).toBe(
      'http://daemon/standalone/sessions/s-standalone/title/history?archived=true',
    );
  });
});
