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
 * `refuseRenewal` and commits with `refuseCommit`; while `unavailable` is
 * set, renewals fail with a 503. `bootLease` is what its grants advertise.
 */
function bootLeaseStore(
  sessionKey: ManagedSessionKey = SESSION_KEY,
  leaseDurationMs?: number,
) {
  const state = {
    bootLease: true,
    refuseRenewal: undefined as unknown,
    refuseCommit: undefined as unknown,
    unavailable: false,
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
      if (state.unavailable)
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'Unavailable.' } },
          503,
        );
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
    ...(leaseDurationMs !== undefined ? { leaseDurationMs } : {}),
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
      expect(stores.longestWriterLeaseMs()).toBe(60_000);
      // Paced by the 60s the acquire was granted, not the 300s it may take:
      // no renewal before an operation, and the first one at half that lease,
      // asking for 300s.
      await journal.read().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(state.renewals).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.renewals).toEqual([300_000]);
      expect(stores.longestWriterLeaseMs()).toBe(300_000);
      // Then paced by the 300s granted: half of it before the next renewal.
      await vi.advanceTimersByTimeAsync(149_000);
      expect(state.renewals).toHaveLength(1);
      state.bootLease = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.renewals).toEqual([300_000, 300_000]);
      expect(journal.bootLeaseDurationMs?.()).toBeUndefined();
      // That renewal was still granted 300s; the next asks for 60s, and the
      // one after it comes half of 60s later.
      await vi.advanceTimersByTimeAsync(150_000);
      expect(state.renewals).toEqual([300_000, 300_000, 60_000]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(state.renewals).toEqual([300_000, 300_000, 60_000, 60_000]);
      expect(stores.longestWriterLeaseMs()).toBe(300_000);
    } finally {
      await stores.stopLocal();
    }
  });

  it('renews a paused writer whose grant still runs once, keeping its generation', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore();
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      stores.pauseWriterRenewal();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(state.renewals).toEqual([]);
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.renewals).toEqual([300_000]);
      expect(state.acquires).toBe(1);
      await vi.advanceTimersByTimeAsync(150_000);
      expect(state.renewals).toHaveLength(2);
      expect(state.acquires).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  it('keeps renewing after a resume meets a transient failure', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore();
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      stores.pauseWriterRenewal();
      state.unavailable = true;
      const resumed = stores.resumeWriterRenewal();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(resumed).resolves.toBe(true);
      const failed = state.renewals.length;
      expect(failed).toBeGreaterThan(0);
      // The timer retries on its own; once the Store answers, it renews.
      state.unavailable = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(state.renewals.length).toBeGreaterThan(failed);
      expect(state.acquires).toBe(1);
      await vi.advanceTimersByTimeAsync(150_000);
      expect(state.renewals.at(-1)).toBe(300_000);
    } finally {
      await stores.stopLocal();
    }
  });

  it('re-acquires after a boot lapse once renewal resumes, without latching renewal off', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore();
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      // Past the 30s renewal the timer would have sent, inside the lease.
      stores.pauseWriterRenewal();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(state.renewals).toEqual([]);

      state.refuseRenewal = BOOT_LAPSED;
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.renewals).toHaveLength(1);
      expect(state.acquires).toBe(2);
      // The new grant renews on its own timer again.
      state.refuseRenewal = undefined;
      await vi.advanceTimersByTimeAsync(30_000);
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
      // Only the commit is refused, against a grant whose own lease still
      // runs; a fresh grant needs no renewal before it.
      state.refuseCommit = BOOT_LAPSED;
      await expect(
        journal.appendTransaction(fixture.genesisTransaction.records),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(state.renewals).toEqual([]);
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.acquires).toBe(2);
    } finally {
      await stores.stopLocal();
    }
  });

  it('keeps a configured lease shorter than 60s instead of lengthening it to 300s', async () => {
    vi.useFakeTimers();
    const { state, stores } = bootLeaseStore(SESSION_KEY, 5_000);
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.bootLeaseDurationMs?.()).toBeUndefined();
      expect(stores.longestWriterLeaseMs()).toBe(5_000);

      await vi.advanceTimersByTimeAsync(2_499);
      expect(state.renewals).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.renewals).toEqual([5_000]);
      expect(stores.longestWriterLeaseMs()).toBe(5_000);

      // A boot lapse refusal still expires the grant and re-acquires cleanly.
      state.refuseRenewal = BOOT_LAPSED;
      await expect(stores.resumeWriterRenewal()).resolves.toBe(true);
      expect(state.acquires).toBe(2);
      expect(stores.longestWriterLeaseMs()).toBe(5_000);
    } finally {
      await stores.stopLocal();
    }
  });

  it('lengthens leases configured at or above 60s and keeps 59999ms unchanged', async () => {
    const short = bootLeaseStore(SESSION_KEY, 59_999);
    const exact = bootLeaseStore(SESSION_KEY, 60_000);
    const longer = bootLeaseStore(SESSION_KEY, 120_000);
    try {
      const shortJournal = await short.stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const exactJournal = await exact.stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const longerJournal = await longer.stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(shortJournal.bootLeaseDurationMs?.()).toBeUndefined();
      expect(exactJournal.bootLeaseDurationMs?.()).toBe(300_000);
      expect(longerJournal.bootLeaseDurationMs?.()).toBe(300_000);
    } finally {
      await short.stores.stopLocal();
      await exact.stores.stopLocal();
      await longer.stores.stopLocal();
    }
  });
});
