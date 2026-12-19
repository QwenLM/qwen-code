/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider diagnostics.listModelAttempts', () => {
  it('posts filters to /session-model-attempts/query and enforces session identity', async () => {
    const page = {
      schemaVersion: 1,
      sessionId: 's1',
      scope: 'self',
      readRevision: '10',
      coveredThroughSequence: '10',
      availability: 'available',
      coverageReasons: [],
      items: [],
      hasMore: false,
      nextCursor: null,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(page))
      .mockResolvedValueOnce(jsonResponse({ ...page, sessionId: 'foreign' }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;

    await expect(
      provider.diagnostics!.listModelAttempts!('s1', {
        clientId: 'c',
        signal,
        turnId: 'turn-1',
        source: 'main',
        cursor: 'cur-1',
        limit: 100,
      }),
    ).resolves.toEqual(page);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://product.example/api/agent/web-shell/v1/session-model-attempts/query',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      sessionId: 's1',
      turnId: 'turn-1',
      source: 'main',
      cursor: 'cur-1',
      limit: 100,
    });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(signal);

    await expect(
      provider.diagnostics!.listModelAttempts!('s1', { clientId: 'c' }),
    ).rejects.toThrow('identity mismatch');
  });
});
