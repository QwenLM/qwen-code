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
  readonly activationLeaseRenewal?: boolean;
  readonly committedSequence?: number;
  readonly lastCommitDigest?: string | null;
}) {
  let writerGeneration = 0;
  let acquireCount = 0;
  let renewCount = 0;
  let sealCount = 0;
  let resourceReads = 0;
  const renewGenerations: number[] = [];
  const lifecycleGenerations: number[] = [];
  const quiesceGenerations: number[] = [];
  const releaseGenerations: number[] = [];
  let releaseAcquire: (() => void) | undefined;
  let acquireParkedResolve: (() => void) | undefined;
  const acquireParked = new Promise<void>((resolve) => {
    acquireParkedResolve = resolve;
  });
  const committedSequence = options.committedSequence ?? 0;
  const lastCommitDigest = options.lastCommitDigest ?? null;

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
        committedSequence,
        lastCommitDigest,
        activationEpoch: 0,
        wakeDispatch: true,
        ephemeralTextDeltas: true,
        activationLeaseRenewal: options.activationLeaseRenewal === true,
      });
    }

    if (route === 'writers:renew') {
      renewCount++;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      renewGenerations.push(Number(body['writerGeneration']));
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
      const activation = body['activation'] as
        | {
            readonly activationId: string;
            readonly epoch: number;
            readonly renewalSeq: number;
            readonly leaseDurationMs: number;
          }
        | undefined;
      return jsonResponse({
        writerGeneration,
        leaseUntil: Date.now() + 120_000,
        journalRevision: 0,
        committedSequence,
        lastCommitDigest,
        activationEpoch: 0,
        wakeDispatch: true,
        ephemeralTextDeltas: true,
        activationLeaseRenewal: options.activationLeaseRenewal === true,
        ...(activation
          ? {
              activationLease: {
                activationId: activation.activationId,
                epoch: activation.epoch,
                renewalSeq: activation.renewalSeq,
                expiresAt: Date.now() + activation.leaseDurationMs,
              },
            }
          : {}),
      });
    }

    if (route === 'writers:seal') {
      sealCount++;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        writerGeneration: body['writerGeneration'],
        state: 'SEALED',
        replayed: false,
      });
    }

    if (route === 'lifecycle:authorize') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      lifecycleGenerations.push(Number(body['writerGeneration']));
      return jsonResponse({ authorized: true });
    }

    if (route === 'writers:quiesce-ownership') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      quiesceGenerations.push(Number(body['writerGeneration']));
      return jsonResponse({ state: 'QUIESCING' });
    }

    if (route === 'writers:release-ownership') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      releaseGenerations.push(Number(body['writerGeneration']));
      return jsonResponse({
        format: 'qwen-hosted-harness-release/1',
        state: 'RELEASED',
        tenantId: SESSION_KEY.tenantId,
        workspaceId: SESSION_KEY.workspaceId,
        sessionId: SESSION_KEY.sessionId,
        operationId: body['operationId'],
        instanceId: body['instanceId'],
        bootId: body['bootId'],
        placementEpoch: body['placementEpoch'],
        writerGeneration: body['writerGeneration'],
        journalRevision: body['journalRevision'],
        committedSequence,
        commitProof: body['commitProof'],
      });
    }

    if (route === 'restore') {
      return jsonResponse({
        state: 'ACTIVE',
        activityDiagnostics: false,
        writerGeneration,
        journalRevision: 0,
        committedSequence,
        lastCommitDigest,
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
      sealCount,
      resourceReads,
      writerGeneration,
      renewGenerations: [...renewGenerations],
      lifecycleGenerations: [...lifecycleGenerations],
      quiesceGenerations: [...quiesceGenerations],
      releaseGenerations: [...releaseGenerations],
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

  it('joins in-flight resumeWriterRenewal() from concurrent settleAppend() without sealing the re-acquired lease', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({});
    let resuming: Promise<boolean> | undefined;
    let settling: Promise<'landed' | 'absent'> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);
      expect(harness.counts().acquireCount).toBe(1);

      vi.setSystemTime(Date.now() + 120_000);
      resuming = harness.stores.resumeWriterRenewal();
      await harness.acquireParked;
      expect(harness.counts().acquireCount).toBe(2);

      // Synchronous capability getters stay intact while reacquire is in flight.
      expect(harness.stores.supportsWakeDispatch()).toBe(true);
      expect(harness.stores.supportsEphemeralTextDeltas()).toBe(true);

      let settleOutcome:
        | { readonly ok: true; readonly result: 'landed' | 'absent' }
        | { readonly ok: false; readonly error: unknown }
        | undefined;
      settling = journal.settleAppend!();
      void settling.then(
        (result) => {
          settleOutcome = { ok: true, result };
        },
        (error: unknown) => {
          settleOutcome = { ok: false, error };
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(settleOutcome).toBeUndefined();
      expect(harness.counts().acquireCount).toBe(2);
      expect(harness.counts().sealCount).toBe(0);
      expect(journal.writerSealed).toBe(false);

      harness.releaseAcquire();
      await expect(resuming).resolves.toBe(true);
      await expect(settling).resolves.toBe('absent');
      expect(harness.counts().acquireCount).toBe(2);
      expect(harness.counts().sealCount).toBe(0);
      expect(journal.writerSealed).toBe(false);
      expect(harness.counts().writerGeneration).toBe(2);
    } finally {
      harness.releaseAcquire();
      await resuming?.catch(() => undefined);
      await settling?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps settleAppend() recoverable when concurrent resumeWriterRenewal() fails with 503', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({ failReacquire: true });
    let resuming: Promise<boolean> | undefined;
    let settling: Promise<'landed' | 'absent'> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);

      vi.setSystemTime(Date.now() + 120_000);
      resuming = harness.stores.resumeWriterRenewal();
      await harness.acquireParked;

      let settleSettled = false;
      let settleError: unknown;
      settling = journal.settleAppend!();
      void settling.catch((error: unknown) => {
        settleSettled = true;
        settleError = error;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settleSettled).toBe(false);

      harness.releaseAcquire();
      await expect(resuming).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(settleSettled).toBe(true);
      expect(settleError).toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(harness.counts().sealCount).toBe(0);
      expect(journal.writerSealed).toBe(false);
    } finally {
      harness.releaseAcquire();
      await resuming?.catch(() => undefined);
      await settling?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('joins in-flight resumeWriterRenewal() from concurrent renewActivation() on generation 2', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({
      activationLeaseRenewal: true,
    });
    let resuming: Promise<boolean> | undefined;
    let renewing: Promise<unknown> | undefined;
    try {
      const journal = await harness.stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(harness.counts().acquireCount).toBe(1);

      vi.setSystemTime(Date.now() + 120_000);
      resuming = harness.stores.resumeWriterRenewal();
      await harness.acquireParked;
      expect(harness.counts().acquireCount).toBe(2);

      let settled = false;
      const leaseDurationMs = 120_000;
      const expectedExpiresAt = Date.now() + leaseDurationMs;
      renewing = journal.renewActivation!({
        activationId: 'act-r1-3',
        epoch: 0,
        renewalSeq: 1,
        leaseDurationMs,
      }).finally(() => {
        settled = true;
      });
      void renewing.catch(() => undefined);

      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(harness.counts().acquireCount).toBe(2);

      harness.releaseAcquire();
      await expect(resuming).resolves.toBe(true);
      await expect(renewing).resolves.toMatchObject({
        activationId: 'act-r1-3',
        renewalSeq: 1,
        expiresAt: expectedExpiresAt,
      });
      expect(harness.counts().acquireCount).toBe(2);
      expect(harness.counts().renewGenerations).toEqual([2]);
    } finally {
      harness.releaseAcquire();
      await resuming?.catch(() => undefined);
      await renewing?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('holds assertWritable(), authorizeLifecycle(), and quiesceOwnership() behind parked reacquireWriter()', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({});
    let settling: Promise<'landed' | 'absent'> | undefined;
    let writable: Promise<void> | undefined;
    let lifecycle: Promise<void> | undefined;
    let quiesce: Promise<void> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);

      vi.setSystemTime(Date.now() + 120_000);
      settling = journal.settleAppend!();
      await harness.acquireParked;

      let writableDone = false;
      let lifecycleDone = false;
      let quiesceDone = false;
      writable = harness.stores.assertWritable().finally(() => {
        writableDone = true;
      });
      lifecycle = harness.stores.authorizeLifecycle().finally(() => {
        lifecycleDone = true;
      });
      quiesce = harness.stores
        .quiesceOwnership({
          placementEpoch: 1,
          instanceId: 'inst-r1-3',
          bootId: 'harness-r1-3',
        })
        .finally(() => {
          quiesceDone = true;
        });
      void writable.catch(() => undefined);
      void lifecycle.catch(() => undefined);
      void quiesce.catch(() => undefined);

      await vi.advanceTimersByTimeAsync(0);
      expect(writableDone).toBe(false);
      expect(lifecycleDone).toBe(false);
      expect(quiesceDone).toBe(false);
      expect(harness.counts().renewGenerations).toEqual([]);
      expect(harness.counts().lifecycleGenerations).toEqual([]);
      expect(harness.counts().quiesceGenerations).toEqual([]);

      harness.releaseAcquire();
      await expect(settling).resolves.toBe('absent');
      await expect(writable).resolves.toBeUndefined();
      await expect(lifecycle).resolves.toBeUndefined();
      await expect(quiesce).resolves.toBeUndefined();
      expect(harness.counts().renewGenerations).toEqual([2]);
      expect(harness.counts().lifecycleGenerations).toEqual([2]);
      expect(harness.counts().quiesceGenerations).toEqual([2]);
    } finally {
      harness.releaseAcquire();
      await settling?.catch(() => undefined);
      await writable?.catch(() => undefined);
      await lifecycle?.catch(() => undefined);
      await quiesce?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('surfaces store 503 instead of writer-inactive from assertWritable() when parked reacquireWriter() fails', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const harness = createParkedAcquireHarness({
      failReacquire: true,
      failRenew: true,
    });
    let settling: Promise<'landed' | 'absent'> | undefined;
    let writable: Promise<void> | undefined;
    try {
      const journal = await leaveUnsettledAppend(harness.stores);

      vi.setSystemTime(Date.now() + 120_000);
      settling = journal.settleAppend!();
      void settling.catch(() => undefined);
      await harness.acquireParked;

      let writableSettled = false;
      let writableError: unknown;
      writable = harness.stores.assertWritable();
      void writable.catch((error: unknown) => {
        writableSettled = true;
        writableError = error;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(writableSettled).toBe(false);

      harness.releaseAcquire();
      await expect(settling).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(writableSettled).toBe(true);
      expect(writableError).toBeInstanceOf(ManagedSessionStoreHttpError);
      expect((writableError as ManagedSessionStoreHttpError).status).toBe(503);
      expect(writableError).not.toSatisfy(
        (error: unknown) =>
          error instanceof ManagedSessionRecordError &&
          error.message === 'the HTTP Managed Session writer is not active.',
      );
    } finally {
      harness.releaseAcquire();
      await settling?.catch(() => undefined);
      await writable?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('waits for parked reacquireWriter() before freezing releaseOwnership() writerGeneration', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const commitDigest = 'a'.repeat(64);
    const harness = createParkedAcquireHarness({
      committedSequence: 1,
      lastCommitDigest: commitDigest,
    });
    let resuming: Promise<boolean> | undefined;
    let releasing: Promise<unknown> | undefined;
    try {
      await harness.stores.journalStore.open({ sessionKey: SESSION_KEY });

      vi.setSystemTime(Date.now() + 120_000);
      resuming = harness.stores.resumeWriterRenewal();
      await harness.acquireParked;

      let releaseDone = false;
      releasing = harness.stores
        .releaseOwnership({
          operationId: 'op-r1-3-release',
          instanceId: 'inst-r1-3',
          bootId: 'harness-r1-3',
          placementEpoch: 1,
          commitProof: {
            lastCommitSequence: 1,
            committedPrefixHash: commitDigest,
          },
        })
        .finally(() => {
          releaseDone = true;
        });
      void releasing.catch(() => undefined);

      await vi.advanceTimersByTimeAsync(0);
      expect(releaseDone).toBe(false);
      expect(harness.counts().releaseGenerations).toEqual([]);

      harness.releaseAcquire();
      await expect(resuming).resolves.toBe(true);
      await expect(releasing).resolves.toMatchObject({
        state: 'RELEASED',
        writerGeneration: 2,
      });
      expect(harness.counts().releaseGenerations).toEqual([2]);
    } finally {
      harness.releaseAcquire();
      await resuming?.catch(() => undefined);
      await releasing?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('surfaces store 503 from releaseOwnership() without freezing ownershipRelease when parked reacquireWriter() fails', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const commitDigest = 'a'.repeat(64);
    const harness = createParkedAcquireHarness({
      failReacquire: true,
      committedSequence: 1,
      lastCommitDigest: commitDigest,
    });
    let resuming: Promise<boolean> | undefined;
    let releasing: Promise<unknown> | undefined;
    try {
      await harness.stores.journalStore.open({ sessionKey: SESSION_KEY });

      vi.setSystemTime(Date.now() + 120_000);
      resuming = harness.stores.resumeWriterRenewal();
      await harness.acquireParked;

      let releaseError: unknown;
      releasing = harness.stores.releaseOwnership({
        operationId: 'op-r1-3-release-outage',
        instanceId: 'inst-r1-3',
        bootId: 'harness-r1-3',
        placementEpoch: 1,
        commitProof: {
          lastCommitSequence: 1,
          committedPrefixHash: commitDigest,
        },
      });
      void releasing.catch((error: unknown) => {
        releaseError = error;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(releaseError).toBeUndefined();
      expect(harness.counts().releaseGenerations).toEqual([]);

      harness.releaseAcquire();
      await expect(resuming).resolves.toBe(true);
      await expect(releasing).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
      expect((releaseError as ManagedSessionStoreHttpError).status).toBe(503);
      // The release body stayed unfrozen, so no later caller is fenced off
      // the Store and the ownership path still runs on the installed grant.
      expect(harness.counts().releaseGenerations).toEqual([]);
      await expect(
        harness.stores.quiesceOwnership({
          placementEpoch: 1,
          instanceId: 'inst-r1-3',
          bootId: 'harness-r1-3',
        }),
      ).resolves.toBeUndefined();
      expect(harness.counts().quiesceGenerations).toEqual([1]);
    } finally {
      harness.releaseAcquire();
      await resuming?.catch(() => undefined);
      await releasing?.catch(() => undefined);
      await harness.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
