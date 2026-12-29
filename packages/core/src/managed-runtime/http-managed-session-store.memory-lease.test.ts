/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-memory-lease',
  workspaceId: 'workspace-memory-lease',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

describe('HTTP Managed Session store personal memory lease', () => {
  it('renews the writer before a memory query only when its lease is due', async () => {
    const routes: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const route = String(input).replace(/^.*\//u, '');
      routes.push(route);
      if (route === 'writers:acquire' || route === 'writers:renew')
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
        });
      if (route === 'memory:query')
        return jsonResponse({ status: 'ok', items: [] });
      throw new Error(`Unexpected route: ${route}`);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: '11111111-1111-4111-8111-111111111111',
      writerToken: 'a'.repeat(32),
      leaseDurationMs: 60_000,
      fetchFn,
    });
    const now = vi.spyOn(Date, 'now');
    try {
      const openedAt = Date.now();
      now.mockReturnValue(openedAt);
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const query = {
        operation: 'recall' as const,
        inputId: 'input',
        callId: 'recall',
        query: 'synthetic',
      };
      await stores.memory(query);
      // The Store checks the lease in the same transaction; renew only when due.
      now.mockReturnValue(openedAt + 50_000);
      await stores.memory(query);
      expect(routes).toEqual([
        'writers:acquire',
        'memory:query',
        'writers:renew',
        'memory:query',
      ]);
    } finally {
      now.mockRestore();
      await stores.stopLocal();
    }
  });
});
