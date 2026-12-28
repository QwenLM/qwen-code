/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { managedToolDetailsLoader } from './managed-tool-details';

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

  it('falls back to single-item gets when an older Spring Boot server returns its default 404 body', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            timestamp: '2026-12-28T00:00:00.000+00:00',
            status: 404,
            error: 'Not Found',
            path: '/api/agent/web-shell/v1/tool-details/batch-get',
          },
          404,
        ),
      )
      .mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { itemId: string };
        return jsonResponse({
          input: { file_path: `${body.itemId}.md` },
          inputStatus: 'available',
          output: `single:${body.itemId}`,
          error: null,
          truncated: false,
          resultStatus: 'available',
          mediaOmitted: false,
        });
      });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const load = managedToolDetailsLoader(
      provider.toolDetails!,
      'session-1',
      'client',
      '[cut]',
    );
    const signal = new AbortController().signal;

    const results = await Promise.all([
      load('turn:item-1', signal),
      load('turn:item-2', signal),
    ]);
    expect(results.map((r) => r.rawOutput)).toEqual([
      'single:item-1',
      'single:item-2',
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://product.example/api/agent/web-shell/v1/tool-details/batch-get',
      'https://product.example/api/agent/web-shell/v1/tool-details/get',
      'https://product.example/api/agent/web-shell/v1/tool-details/get',
    ]);
  });
});
