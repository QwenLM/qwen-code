/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-claim-retry',
  workspaceId: 'workspace-claim-retry',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

function droppedConnection(): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('other side closed'), {
      code: 'UND_ERR_SOCKET',
    }),
  });
}

async function withClaimStore(
  claim: (attempt: number) => Response,
  run: (
    stores: ReturnType<typeof createHttpManagedSessionStores>,
    claimBodies: unknown[],
  ) => Promise<void>,
): Promise<void> {
  const claimBodies: unknown[] = [];
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/writers:acquire'))
      return jsonResponse({
        writerGeneration: 1,
        leaseUntil: Date.now() + 60_000,
        journalRevision: 0,
        committedSequence: 0,
        lastCommitDigest: null,
        activationEpoch: 0,
      });
    if (url.endsWith('/user-messages:claim')) {
      claimBodies.push(JSON.parse(String(init?.body)));
      return claim(claimBodies.length);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey: SESSION_KEY,
    writerId: '11111111-1111-4111-8111-111111111111',
    writerToken: 'a'.repeat(32),
    fetchFn,
  });
  try {
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await run(stores, claimBodies);
  } finally {
    await stores.stopLocal();
  }
}

describe('HTTP Managed Session store user message claim retry (#21255)', () => {
  it('asks again for the same prompt after a dropped claim connection', async () => {
    const claimed = [
      {
        id: 'umsg_1',
        revision: 1,
        input: [{ type: 'text', text: 'guidance' }],
      },
    ];
    await withClaimStore(
      (attempt) => {
        if (attempt === 1) throw droppedConnection();
        return jsonResponse(claimed);
      },
      async (stores, claimBodies) => {
        await expect(stores.claimUserMessages('prompt-a')).resolves.toEqual(
          claimed,
        );
        expect(claimBodies).toHaveLength(2);
        expect(claimBodies[1]).toEqual(claimBodies[0]);
      },
    );
  });

  it('ends a persistently failing claim after three attempts with the transport cause', async () => {
    await withClaimStore(
      () => {
        throw droppedConnection();
      },
      async (stores, claimBodies) => {
        const failure = stores.claimUserMessages('prompt-a');
        await expect(failure).rejects.toBeInstanceOf(
          ManagedSessionStoreTransportError,
        );
        await expect(failure).rejects.toThrow(
          'Managed Session Store POST /user-messages:claim failed after 3 attempts: Managed Session Store request failed: fetch failed (UND_ERR_SOCKET).',
        );
        expect(claimBodies).toHaveLength(3);
      },
    );
  });

  it('does not retry an explicit claim refusal', async () => {
    await withClaimStore(
      () =>
        jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'fenced',
            },
          },
          409,
        ),
      async (stores, claimBodies) => {
        await expect(
          stores.claimUserMessages('prompt-a'),
        ).rejects.toBeInstanceOf(ManagedSessionStoreHttpError);
        expect(claimBodies).toHaveLength(1);
      },
    );
  });
});
