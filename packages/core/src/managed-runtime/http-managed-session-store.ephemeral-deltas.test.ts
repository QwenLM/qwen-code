/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-ephemeral',
  workspaceId: 'workspace-ephemeral',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};
const WRITER_TOKEN = 'a'.repeat(32);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

function writerGrant(
  ephemeralTextDeltas: boolean,
  leaseUntil = Date.now() + 60_000,
) {
  return {
    writerGeneration: 1,
    leaseUntil,
    journalRevision: 0,
    committedSequence: 0,
    lastCommitDigest: null,
    activationEpoch: 0,
    ephemeralTextDeltas,
  };
}

describe('HTTP Managed Session store ephemeral text deltas contract', () => {
  it('tracks ephemeralTextDeltas capability across acquire and renewal', async () => {
    vi.useFakeTimers();
    try {
      let advertiseEphemeral = true;
      const fetchFn = vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (
          url.endsWith('/writers:acquire') ||
          url.endsWith('/writers:renew')
        ) {
          return jsonResponse(
            writerGrant(advertiseEphemeral, Date.now() + 6_000),
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: '11111111-1111-4111-8111-111111111111',
        writerToken: WRITER_TOKEN,
        leaseDurationMs: 6_000,
        fetchFn,
      });

      expect(stores.supportsEphemeralTextDeltas()).toBe(false);

      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      expect(stores.supportsEphemeralTextDeltas()).toBe(true);

      advertiseEphemeral = false;
      await stores.assertWritable();
      expect(stores.supportsEphemeralTextDeltas()).toBe(false);

      advertiseEphemeral = true;
      await stores.assertWritable();
      expect(stores.supportsEphemeralTextDeltas()).toBe(true);

      await stores.stopLocal();
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses optional deltaCursor in event ingest receipts', async () => {
    let ingestReply: Record<string, unknown> = {
      cursor: 4,
      deltaCursor: 12,
      leaseRenewAfterMillis: 20_000,
      terminal: false,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse(writerGrant(true));
      }
      if (url.endsWith('/events:ingest')) {
        return jsonResponse(ingestReply);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: '11111111-1111-4111-8111-111111111111',
      writerToken: WRITER_TOKEN,
      fetchFn,
    });

    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const withDelta = await stores.ingestEvents({
        eventEpoch: 'epoch_1',
        turnId: 'turn_1',
        promptId: 'prompt_1',
        afterSequence: 4,
        throughSequence: 4,
        events: [],
      });
      expect(withDelta).toEqual({
        cursor: 4,
        deltaCursor: 12,
        leaseRenewAfterMillis: 20_000,
        terminal: false,
      });

      ingestReply = {
        cursor: 5,
        leaseRenewAfterMillis: 20_000,
        terminal: true,
      };
      const legacyReceipt = await stores.ingestEvents({
        eventEpoch: 'epoch_1',
        turnId: 'turn_1',
        promptId: 'prompt_1',
        afterSequence: 4,
        throughSequence: 5,
        events: [],
      });
      expect(legacyReceipt).toEqual({
        cursor: 5,
        leaseRenewAfterMillis: 20_000,
        terminal: true,
      });
      expect('deltaCursor' in legacyReceipt).toBe(false);

      ingestReply = {
        cursor: 5,
        deltaCursor: -1,
        leaseRenewAfterMillis: 20_000,
        terminal: false,
      };
      await expect(
        stores.ingestEvents({
          eventEpoch: 'epoch_1',
          turnId: 'turn_1',
          promptId: 'prompt_1',
          afterSequence: 5,
          throughSequence: 5,
          events: [],
        }),
      ).rejects.toThrow(/deltaCursor/);
    } finally {
      await stores.stopLocal();
    }
  });
});
