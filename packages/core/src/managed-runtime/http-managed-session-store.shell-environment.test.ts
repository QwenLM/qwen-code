/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-environment',
  workspaceId: 'workspace-environment',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

async function openStores(
  shellEnvironment: boolean,
  answer?: unknown,
  renewed = shellEnvironment,
) {
  const queries: unknown[] = [];
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey: SESSION_KEY,
    writerId: 'harness-a',
    writerToken: 'a'.repeat(32),
    fetchFn: vi.fn<typeof fetch>(async (input, init) => {
      if (!String(input).endsWith('/shell-environment:query'))
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
          shellEnvironment: String(input).endsWith('/writers:renew')
            ? renewed
            : shellEnvironment,
        });
      queries.push(JSON.parse(String(init?.body)));
      return jsonResponse(answer);
    }),
  });
  await stores.journalStore.open({ sessionKey: SESSION_KEY });
  return { stores, queries };
}

describe('HTTP Managed Session store Shell environment', () => {
  it.each([
    [
      { PROJECT_ID: 'alpha', REGION: null },
      { PROJECT_ID: 'alpha', REGION: null },
    ],
    [null, undefined],
  ])('asks for the environment of one input: %j', async (answer, expected) => {
    const { stores, queries } = await openStores(true, answer);
    try {
      await expect(stores.shellEnvironment('loop:1')).resolves.toEqual(
        expected,
      );
      expect(queries).toEqual([
        {
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          inputId: 'loop:1',
        },
      ]);
    } finally {
      await stores.stopLocal();
    }
  });

  it('fails closed on a malformed answer', async () => {
    const { stores } = await openStores(true, { PATH: '/tmp' });
    try {
      await expect(stores.shellEnvironment('loop:1')).rejects.toThrow(
        'refused name',
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it('follows the offer of the latest writer grant', async () => {
    const { stores, queries } = await openStores(false, null, true);
    try {
      await stores.shellEnvironment('loop:1');
      expect(queries).toHaveLength(0);
      await stores.assertWritable();
      await stores.shellEnvironment('loop:1');
      expect(queries).toHaveLength(1);
    } finally {
      await stores.stopLocal();
    }
  });

  it('does not ask a server that does not offer it', async () => {
    const { stores, queries } = await openStores(false);
    try {
      await expect(stores.shellEnvironment('loop:1')).resolves.toBeUndefined();
      expect(queries).toEqual([]);
    } finally {
      await stores.stopLocal();
    }
  });
});
