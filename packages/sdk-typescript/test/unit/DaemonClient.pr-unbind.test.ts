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
  it('sends unbindPr and preserves an explicit empty prs array while rejecting all-invalid arrays', async () => {
    const emptyFetch = vi.fn(async () =>
      jsonResponse(200, { sessionId: 's-1', prs: [] }),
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
    expect(unbound).toEqual({ prs: [] });

    const invalidFetch = vi.fn(async () =>
      jsonResponse(200, {
        sessionId: 's-1',
        prs: [{ number: 42, url: 'javascript:alert(1)' }],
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
  });
});
