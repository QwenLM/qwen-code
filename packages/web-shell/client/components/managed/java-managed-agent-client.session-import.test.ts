/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('JavaManagedAgentClient & Provider session import routes', () => {
  it('posts to all five WebShell session-imports routes and preserves sessionImportSupported', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        if (url.endsWith('/session-options/query')) {
          return jsonResponse({
            approvalMode: 'default',
            availableApprovalModes: ['default', 'auto-edit', 'yolo'],
            sessionImportSupported: true,
          });
        }
        if (url.endsWith('/session-imports/upload-urls')) {
          return jsonResponse({
            mode: 'multipart',
            partSizeBytes: 16777216,
            partCount: 2,
            urls: [],
          });
        }
        return jsonResponse({
          importId: 'imp_123',
          state: 'pending',
          phase: 'awaiting_upload',
        });
      });

    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const options = await client.getSessionOptions('qwen-code');
    expect(options.sessionImportSupported).toBe(true);

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      agentId: 'qwen-code',
      productScope: 'test:session-import',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    expect(provider.sessionImports).toBeDefined();

    await provider.sessionImports!.create(
      {
        agentId: 'qwen-code',
        sourceFormat: 'qwen-chat-record-jsonl/1',
        expectedBytes: 1024,
      },
      { clientId: 'c1', idempotencyKey: 'idem-1' },
    );
    await provider.sessionImports!.refreshUploadUrls(
      { importId: 'imp_123', partNumbers: [1, 2] },
      { clientId: 'c1' },
    );
    await provider.sessionImports!.start(
      { importId: 'imp_123', parts: [{ partNumber: 1, etag: '"e1"' }] },
      { clientId: 'c1' },
    );
    await provider.sessionImports!.get('imp_123', { clientId: 'c1' });
    await provider.sessionImports!.cancel('imp_123', { clientId: 'c1' });

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/agent/web-shell/v1/session-options/query',
      '/api/agent/web-shell/v1/session-imports/create',
      '/api/agent/web-shell/v1/session-imports/upload-urls',
      '/api/agent/web-shell/v1/session-imports/start',
      '/api/agent/web-shell/v1/session-imports/get',
      '/api/agent/web-shell/v1/session-imports/cancel',
    ]);
    expect(calls[1]!.body).toMatchObject({
      idempotencyKey: 'idem-1',
      agentId: 'qwen-code',
      sourceFormat: 'qwen-chat-record-jsonl/1',
      expectedBytes: 1024,
    });
    expect(typeof calls[1]!.body['requestId']).toBe('string');
  });
});
