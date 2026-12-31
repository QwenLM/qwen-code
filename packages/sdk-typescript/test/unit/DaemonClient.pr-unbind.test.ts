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

describe('DaemonClient.updateSessionMetadata — unbindPr', () => {
  it('sends unbindPr, preserves explicit empty prs and valid unboundPr, and rejects invalid payloads', async () => {
    const removedPr = {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open' as const,
    };
    const emptyFetch = vi.fn(async () =>
      jsonResponse(200, { sessionId: 's-1', prs: [], unboundPr: removedPr }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: emptyFetch as unknown as typeof fetch,
    });

    const unbound = await client.updateSessionMetadata('s-1', {
      unbindPr: {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
      },
    });
    const [, init] = emptyFetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toEqual({
      unbindPr: {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
      },
    });
    expect(unbound).toEqual({ prs: [], unboundPr: removedPr });

    const invalidFetch = vi.fn(async () =>
      jsonResponse(200, {
        sessionId: 's-1',
        prs: [{ number: 42, url: 'javascript:alert(1)' }],
        unboundPr: { number: 42, url: 'javascript:alert(1)' },
      }),
    );
    const hostileClient = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: invalidFetch as unknown as typeof fetch,
    });
    const hostile = await hostileClient.updateSessionMetadata('s-1', {
      unbindPr: { number: 42 },
    });
    expect(hostile).toEqual({});
    expect(hostile.prs).toBeUndefined();
    expect(hostile.unboundPr).toBeUndefined();
  });
});
