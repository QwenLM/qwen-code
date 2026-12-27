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

describe('createJavaManagedAgentProvider tool details batching', () => {
  it('batches tool details queries via POST /tool-details/batch-get with authenticated cancellable requests', async () => {
    const batchResponse = {
      items: {
        'item-1': {
          status: 'available',
          details: {
            input: { file_path: 'README.md' },
            inputStatus: 'available',
            output: 'hello',
            error: null,
            truncated: false,
            resultStatus: 'available',
            mediaOmitted: false,
          },
        },
        'item-missing': { status: 'unavailable' },
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(batchResponse));
    const abort = new AbortController();
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      getHeaders: () => ({
        'X-Qwen-Tenant-Id': 'tenant',
        'X-Qwen-Actor-Id': 'actor',
      }),
      fetch: fetchImpl,
    });
    expect(provider.toolDetails!.maxBatchItems).toBe(20);
    expect(
      await provider.toolDetails!.getBatch!(
        'session-1',
        ['item-1', 'item-missing'],
        {
          clientId: 'client',
          signal: abort.signal,
        },
      ),
    ).toEqual(batchResponse);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/tool-details/batch-get',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      sessionId: 'session-1',
      itemIds: ['item-1', 'item-missing'],
    });
    expect(request?.signal).toBe(abort.signal);
    expect(new Headers(request?.headers).get('X-Qwen-Tenant-Id')).toBe(
      'tenant',
    );
    expect(new Headers(request?.headers).get('X-Qwen-Actor-Id')).toBe('actor');
  });
});
