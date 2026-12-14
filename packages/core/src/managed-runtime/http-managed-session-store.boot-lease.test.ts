/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import {
  ManagedSessionAppendUnsettledError,
  type ManagedSessionKey,
} from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-boot',
  workspaceId: 'workspace-boot',
  sessionId: '550e8400-e29b-41d4-a716-446655440011',
};
const BOOT_LAPSED = {
  error: {
    code: 'managed_session_writer_boot_lapsed',
    message: 'The boot lease has lapsed.',
  },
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

function grant(writerGeneration: number, leaseMs: number, bootLease: boolean) {
  return {
    writerGeneration,
    leaseUntil: Date.now() + leaseMs,
    journalRevision: 0,
    committedSequence: 0,
    lastCommitDigest: null,
    activationEpoch: 0,
    bootLease,
  };
}

/**
 * A Store that grants each request's lease and refuses renewals with
 * `refuseRenewal` and commits with `refuseCommit`; `bootLease` is what its
 * grants advertise.
 */
function bootLeaseStore(sessionKey: ManagedSessionKey = SESSION_KEY) {
  const state = {
    bootLease: true,
    refuseRenewal: undefined as unknown,
    refuseCommit: undefined as unknown,
    generation: 0,
    acquires: 0,
    renewals: [] as number[],
  };
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
    if (url.endsWith('/writers:acquire')) {
      state.acquires++;
      state.generation++;
      return jsonResponse(
        grant(state.generation, body['leaseMillis'] as number, state.bootLease),
      );
    }
    if (url.endsWith('/writers:renew')) {
      state.renewals.push(body['leaseMillis'] as number);
      if (state.refuseRenewal !== undefined)
        return jsonResponse(state.refuseRenewal, 409);
      return jsonResponse(
        grant(state.generation, body['leaseMillis'] as number, state.bootLease),
      );
    }
    if (url.endsWith('/transactions:commit')) {
      return jsonResponse(state.refuseCommit, 409);
    }
    // A refusal is annotated with a head read this Store does not serve.
    return jsonResponse(
      { error: { code: 'not_found', message: 'Not found.' } },
      404,
    );
  });
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey,
    writerId: '11111111-1111-4111-8111-111111111111',
    writerToken: 'a'.repeat(32),
    fetchFn,
  });
  return { state, stores };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('HTTP Managed Session store boot lease', () => {
  it('takes the longest lease while its grant carries a boot lease, and its own lease once a grant drops it', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore();
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.bootLeaseDurationMs?.()).toBe(300_000);
      expect(stores.longestWriterLeaseMs()).toBe(300_000);
      // The acquire asked for the configured 60s; the first renewal, before
      // that lease runs out, asks for 300s.
      await vi.advanceTimersByTimeAsync(59_500);
      expect(state.renewals).toEqual([300_000]);
      // Paced by the 300s lease: half of it before the next renewal.
      await vi.advanceTimersByTimeAsync(149_000);
      expect(state.renewals).toHaveLength(1);
      state.bootLease = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.renewals).toEqual([300_000, 300_000]);
      expect(journal.bootLeaseDurationMs?.()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(state.renewals).toEqual([300_000, 300_000, 60_000]);
      expect(stores.longestWriterLeaseMs()).toBe(300_000);
    } finally {
      await stores.stopLocal();
    }
  });

  it('re-acquires after a boot lapse once renewal resumes, without latching renewal off', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore();
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      // Past the 59.5s renewal the timer would have sent, inside the lease.
      stores.pauseWriterRenewal();
      await vi.advanceTimersByTimeAsync(59_800);
      expect(state.renewals).toEqual([]);

      state.refuseRenewal = BOOT_LAPSED;
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.renewals).toHaveLength(1);
      expect(state.acquires).toBe(2);
      // The new grant renews on its own timer again.
      state.refuseRenewal = undefined;
      await vi.advanceTimersByTimeAsync(59_500);
      expect(state.renewals).toHaveLength(2);
      // A stop is a fence, which a resume does not undo.
      stores.stopWriterRenewal();
      await expect(stores.resumeWriterRenewal()).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(state.renewals).toHaveLength(2);
      expect(state.acquires).toBe(2);
    } finally {
      await stores.stopLocal();
    }
  });

  it('keeps a commit refused for a boot lapse unsettled and re-acquires on resume', async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL(
          './contracts/managed-session-store-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      sessionKey: ManagedSessionKey;
      genesisTransaction: { records: unknown[] };
    };
    const { state, stores } = bootLeaseStore(fixture.sessionKey);
    try {
      const journal = await stores.journalStore.open({
        sessionKey: fixture.sessionKey,
      });
      // The renewal before the commit succeeds; only the commit is refused,
      // against a grant whose own lease still runs.
      state.refuseCommit = BOOT_LAPSED;
      await expect(
        journal.appendTransaction(fixture.genesisTransaction.records),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(state.renewals).toEqual([300_000]);
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.acquires).toBe(2);
    } finally {
      await stores.stopLocal();
    }
  });
});
