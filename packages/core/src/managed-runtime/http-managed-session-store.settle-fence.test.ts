/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createHttpManagedSessionStores,
  type HttpManagedSessionStores,
} from './http-managed-session-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  type ManagedSessionKey,
} from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-settle-fence',
  workspaceId: 'workspace-settle-fence',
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

describe('HTTP Managed Session store settlement fence sealing (#14674)', () => {
  it.each([
    {
      name: 'head advances past the pending append revision',
      settledRevision: 2,
      expectedMessage: 'the journal advanced to revision 2',
    },
    {
      name: 'append position holds a different transaction digest',
      settledRevision: 1,
      expectedMessage: 'the journal holds a different transaction',
    },
  ])(
    'seals the re-acquired writer lease when settleAppend fences ($name)',
    async ({ settledRevision, expectedMessage }) => {
      vi.useFakeTimers({ now: 1_790_000_000_000 });
      let stores: HttpManagedSessionStores | undefined;
      try {
        let writerGeneration = 0;
        let acquireCount = 0;
        let renewCount = 0;
        let sealCount = 0;
        const sealedGenerations: number[] = [];
        let journalRevision = 0;

        const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
          const url = new URL(
            typeof input === 'string' ? input : input.toString(),
          );
          const route = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
          if (route === 'writers:acquire') {
            acquireCount++;
            writerGeneration++;
            return jsonResponse({
              writerGeneration,
              leaseUntil: Date.now() + 120_000,
              journalRevision,
              committedSequence: 0,
              lastCommitDigest: null,
              activationEpoch: 0,
            });
          }
          if (route === 'writers:renew') {
            renewCount++;
            return jsonResponse({
              writerGeneration,
              leaseUntil: Date.now() + 120_000,
              journalRevision,
              committedSequence: 0,
              lastCommitDigest: null,
              activationEpoch: 0,
            });
          }
          if (route === 'writers:seal') {
            sealCount++;
            const body = JSON.parse(String(init?.body)) as Record<
              string,
              unknown
            >;
            sealedGenerations.push(Number(body['writerGeneration']));
            return jsonResponse({
              writerGeneration: body['writerGeneration'],
              state: 'SEALED',
              replayed: false,
            });
          }
          if (route === 'restore') {
            return jsonResponse({
              state: 'ACTIVE',
              activityDiagnostics: false,
              writerGeneration,
              journalRevision,
              committedSequence: 0,
              activationEpoch: 0,
              compactedThroughRevision: 0,
              recoveryStatus: 'READY',
            });
          }
          if (route === 'transactions') {
            return jsonResponse({
              transactions:
                journalRevision === 0
                  ? []
                  : [
                      {
                        journalRevision,
                        transactionId: 'txn-other-writer',
                        operation: 'createSession',
                        commandId: 'cmd-other-writer',
                        contentDigest: 'e'.repeat(64),
                        firstSequence: 1,
                        lastSequence: 1,
                        eventCount: 1,
                        eventsDigest: 'd'.repeat(64),
                        previousCommitDigest: null,
                        commitDigest: 'c'.repeat(64),
                        writerGeneration,
                        activationEpoch: 0,
                        latestCheckpointResourceId: null,
                        recordEncoding: 'identity',
                        recordBytesBase64:
                          Buffer.from('other-writer\n').toString('base64'),
                        byteLength: 13,
                        recordDigest: 'f'.repeat(64),
                      },
                    ],
              nextRevision: journalRevision,
              hasMore: false,
            });
          }
          if (
            route === 'transactions:commit' ||
            route === 'transactions:commit-v2'
          ) {
            return jsonResponse(
              { error: { code: 'store_unavailable', message: 'outage' } },
              503,
            );
          }
          throw new Error(`Unexpected route: ${route}`);
        });

        stores = createHttpManagedSessionStores({
          baseUrl: 'http://127.0.0.1:8080',
          sessionKey: SESSION_KEY,
          writerId: 'harness-a',
          writerToken: 'a'.repeat(32),
          leaseDurationMs: 120_000,
          fetchFn,
        });
        const journal = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        const definitionRef = await stores.resourceStore.publish(
          'managed-session-definition',
          Buffer.from('{"model":"test"}', 'utf8'),
        );
        const rootSnapshotRef = await stores.resourceStore.publish(
          'managed-session-root-snapshot',
          Buffer.from('{"version":1,"messages":[]}', 'utf8'),
        );

        let openSettled = false;
        const opening = LocalManagedSessionAuthority.open({
          journal,
          resources: stores.resourceStore,
          sessionKey: SESSION_KEY,
          cwd: '/workspace',
          version: 'test',
          create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
        }).finally(() => {
          openSettled = true;
        });
        void opening.catch(() => undefined);
        for (let step = 0; !openSettled && step < 10; step++) {
          await vi.advanceTimersByTimeAsync(250);
        }
        expect(openSettled).toBe(true);
        await expect(opening).rejects.toBeInstanceOf(
          ManagedSessionAppendUnsettledError,
        );
        expect(acquireCount).toBe(1);
        expect(sealCount).toBe(0);
        expect(renewCount).toBe(0);

        // Advance past the 120 s writer lease so inner settleAppend() calls
        // reacquireWriter() and mints generation 2 before hitting the fence.
        journalRevision = settledRevision;
        vi.setSystemTime(Date.now() + 120_000);
        await expect(journal.settleAppend!()).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof ManagedSessionJournalFencedError &&
            error.message.includes(expectedMessage),
        );
        expect(acquireCount).toBe(2);
        expect(sealCount).toBe(1);
        expect(sealedGenerations).toEqual([2]);
        expect(journal.writerSealed).toBe(true);

        // Keepalive must stay stopped on the fenced generation too.
        await vi.advanceTimersByTimeAsync(120_000);
        expect(renewCount).toBe(0);
      } finally {
        await stores?.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );
});
