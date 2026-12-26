/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
  type HttpManagedSessionStores,
} from './http-managed-session-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-reacquire-window',
  workspaceId: 'workspace-reacquire-window',
  sessionId: '550e8400-e29b-41d4-a716-446655440013',
};

const RESOURCE_BYTES = Buffer.from('{"child":"payload"}', 'utf8');
const UNCACHED_RESOURCE_REF: ManagedSessionDurableRef = {
  resourceId: 'res-remote-child-input',
  kind: 'managed-child-input',
  schemaVersion: 1,
  byteLength: RESOURCE_BYTES.byteLength,
  digest: createHash('sha256').update(RESOURCE_BYTES).digest('hex'),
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

function createParkedAcquireHarness(options: {
  readonly failReacquire?: boolean;
  readonly failRenew?: boolean;
}) {
  let writerGeneration = 0;
  let acquireCount = 0;
  let renewCount = 0;
  let resourceReads = 0;
  let releaseAcquire: (() => void) | undefined;
  let acquireParkedResolve: (() => void) | undefined;
  const acquireParked = new Promise<void>((resolve) => {
    acquireParkedResolve = resolve;
  });

  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const route = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);

    if (route === 'writers:acquire') {
      acquireCount++;
      if (acquireCount >= 2) {
        acquireParkedResolve?.();
        await new Promise<void>((resolve) => {
          releaseAcquire = resolve;
        });
        if (options.failReacquire) {
          return jsonResponse(
            {
              error: {
                code: 'store_unavailable',
                message: 'reacquire unavailable',
              },
            },
            503,
          );
        }
      }
      writerGeneration++;
      return jsonResponse({
        writerGeneration,
        leaseUntil: Date.now() + 120_000,
        journalRevision: 0,
        committedSequence: 0,
        lastCommitDigest: null,
        activationEpoch: 0,
      });
    }

    if (route === 'writers:renew') {
      renewCount++;
      if (options.failRenew) {
        return jsonResponse(
          {
            error: {
              code: 'store_unavailable',
              message: 'renew unavailable',
            },
          },
          503,
        );
      }
      return jsonResponse({
        writerGeneration,
        leaseUntil: Date.now() + 120_000,
        journalRevision: 0,
        committedSequence: 0,
        lastCommitDigest: null,
        activationEpoch: 0,
      });
    }

    if (route === 'writers:seal') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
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
        journalRevision: 0,
        committedSequence: 0,
        activationEpoch: 0,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
      });
    }

    if (route === 'transactions:commit' || route === 'transactions:commit-v2') {
      return jsonResponse(
        { error: { code: 'store_unavailable', message: 'outage' } },
        503,
      );
    }

    if (
      url.pathname.endsWith(`/resources/${UNCACHED_RESOURCE_REF.resourceId}`)
    ) {
      resourceReads++;
      return new Response(RESOURCE_BYTES, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'X-Qwen-Resource-Kind': UNCACHED_RESOURCE_REF.kind,
          'X-Qwen-Resource-Schema-Version': String(
            UNCACHED_RESOURCE_REF.schemaVersion,
          ),
          'X-Qwen-Resource-Digest': UNCACHED_RESOURCE_REF.digest,
        },
      });
    }

    throw new Error(`Unexpected route: ${url.pathname}`);
  });

  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey: SESSION_KEY,
    writerId: 'harness-r1-3',
    writerToken: 'b'.repeat(32),
    leaseDurationMs: 120_000,
    fetchFn,
  });

  return {
    stores,
    acquireParked,
    releaseAcquire: () => {
      releaseAcquire?.();
      releaseAcquire = undefined;
    },
    counts: () => ({
      acquireCount,
      renewCount,
      resourceReads,
      writerGeneration,
    }),
  };
}

async function leaveUnsettledAppend(stores: HttpManagedSessionStores) {
  const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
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
  return journal;
}

describe('HTTP Managed Session store reacquireWriter grant-less window (#14674 R1-3)', () => {
  it('holds concurrent resourceStore.read() behind parked reacquireWriter() instead of throwing writer-inactive', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({});
    let settling: Promise<'landed' | 'absent'> | undefined;
    let reading: Promise<Buffer> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);
      expect(harness.counts().acquireCount).toBe(1);

      vi.setSystemTime(Date.now() + 120_000);
      settling = journal.settleAppend!();
      await harness.acquireParked;
      expect(harness.counts().acquireCount).toBe(2);

      let readOutcome:
        | { readonly ok: true; readonly bytes: Buffer }
        | { readonly ok: false; readonly error: unknown }
        | undefined;
      reading = harness.stores.resourceStore.read(UNCACHED_RESOURCE_REF);
      void reading.then(
        (bytes) => {
          readOutcome = { ok: true, bytes };
        },
        (error: unknown) => {
          readOutcome = { ok: false, error };
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      // ensureWriter() waits on acquirePromise instead of throwing
      // ManagedSessionRecordError('the HTTP Managed Session writer is not active.').
      expect(readOutcome).toBeUndefined();
      expect(harness.counts().resourceReads).toBe(0);

      harness.releaseAcquire();
      await expect(settling).resolves.toBe('absent');
      const bytes = await reading;
      expect(bytes.equals(RESOURCE_BYTES)).toBe(true);
      expect(harness.counts().resourceReads).toBe(1);
      expect(harness.counts().writerGeneration).toBe(2);
    } finally {
      harness.releaseAcquire();
      await settling?.catch(() => undefined);
      await reading?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('restores the expired grant before ensureWriter() resumes when parked reacquireWriter() fails', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({
      failReacquire: true,
      failRenew: true,
    });
    let settling: Promise<'landed' | 'absent'> | undefined;
    let reading: Promise<Buffer> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);

      vi.setSystemTime(Date.now() + 120_000);
      settling = journal.settleAppend!();
      void settling.catch(() => undefined);
      await harness.acquireParked;

      let readSettled = false;
      let readError: unknown;
      reading = harness.stores.resourceStore.read(UNCACHED_RESOURCE_REF);
      void reading.catch((error: unknown) => {
        readSettled = true;
        readError = error;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(readSettled).toBe(false);

      harness.releaseAcquire();
      for (let step = 0; !readSettled && step < 20; step++) {
        await vi.advanceTimersByTimeAsync(500);
      }

      expect(readSettled).toBe(true);
      await expect(settling).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(readError).toBeInstanceOf(ManagedSessionStoreHttpError);
      expect((readError as ManagedSessionStoreHttpError).status).toBe(503);
      // Critically, the failure must not degrade into a local writer-inactive
      // record refusal after the failed reacquire restores the expired grant.
      expect(readError).not.toSatisfy(
        (error: unknown) =>
          error instanceof ManagedSessionRecordError &&
          error.message === 'the HTTP Managed Session writer is not active.',
      );
      expect(harness.counts().renewCount).toBeGreaterThanOrEqual(1);
    } finally {
      harness.releaseAcquire();
      await settling?.catch(() => undefined);
      await reading?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
