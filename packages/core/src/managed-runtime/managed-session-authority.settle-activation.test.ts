/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type {
  ManagedSessionActivationLease,
  ManagedSessionJournalHandle,
  ManagedSessionJournalScan,
  ManagedSessionResourceStore,
} from './managed-session-storage.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-r1-25',
  workspaceId: 'workspace-r1-25',
  sessionId: '550e8400-e29b-41d4-a716-446655440025',
};

function createMemoryResourceStore(): ManagedSessionResourceStore & {
  readonly published: Array<{
    readonly ref: ManagedSessionDurableRef;
    readonly bytes: Buffer;
  }>;
} {
  let seq = 0;
  const byId = new Map<string, Buffer>();
  const published: Array<{
    readonly ref: ManagedSessionDurableRef;
    readonly bytes: Buffer;
  }> = [];
  return {
    published,
    async publish(kind, bytes, resourceId) {
      const id = resourceId ?? `res-${++seq}`;
      const copy = Buffer.from(bytes);
      byId.set(id, copy);
      const ref: ManagedSessionDurableRef = {
        resourceId: id,
        kind,
        schemaVersion: 1,
        byteLength: copy.byteLength,
        digest: createHash('sha256').update(copy).digest('hex'),
      };
      published.push({ ref, bytes: copy });
      return ref;
    },
    async read(ref) {
      const bytes = byId.get(ref.resourceId);
      if (!bytes) throw new Error(`Missing resource ${ref.resourceId}`);
      return Buffer.from(bytes);
    },
  };
}

function emptyScan(): ManagedSessionJournalScan {
  return {
    events: [],
    transactions: new Map(),
    committed: 0,
    lastMarkerDigest: null,
    lastRecordUuid: null,
    activation: undefined,
    committedBytes: 0,
    headerBytes: 0,
    uncommittedBytes: 0,
    uncommitted: 0,
    foreignRecords: 0,
    engineRecords: 0,
  };
}

async function runUntilSettledWithFakeTimers<T>(
  promise: Promise<T>,
): Promise<void> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let step = 0; !settled && step < 10; step++) {
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(settled).toBe(true);
}

async function openAuthorityWithFirstActivation(
  journal: ManagedSessionJournalHandle,
  resources: ManagedSessionResourceStore,
) {
  const definitionRef = await resources.publish(
    'managed-session-definition',
    Buffer.from('{"model":"test"}', 'utf8'),
  );
  const rootSnapshotRef = await resources.publish(
    'managed-session-root-snapshot',
    Buffer.from('{"version":1,"messages":[]}', 'utf8'),
  );
  const authority = await LocalManagedSessionAuthority.open({
    journal,
    resources,
    sessionKey: SESSION_KEY,
    cwd: '/workspace',
    version: 'test',
    now: () => Date.now(),
    create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
  });
  await authority.installActivation({
    activationId: 'act-a',
    workerId: 'worker-a',
    leaseDurationMs: 60_000,
  });
  return authority;
}

describe('LocalManagedSessionAuthority pre-queue settlement for activation transitions (#14674 R1-25)', () => {
  it('settles an unsettled-then-landed installActivation before computing the next install epoch and body', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    try {
      const resources = createMemoryResourceStore();
      let outage = false;
      let landedSettleCalls = 0;
      const journal: ManagedSessionJournalHandle = {
        sessionKey: SESSION_KEY,
        writerSealed: false,
        async read() {
          return emptyScan();
        },
        async appendTransaction(_records, parsed) {
          if (
            outage &&
            parsed?.marker.operation === 'installActivation' &&
            parsed.marker.commandId === 'act-b:active'
          ) {
            throw new ManagedSessionAppendUnsettledError(
              new Error('lost ack for act-b install'),
            );
          }
        },
        async settleAppend() {
          if (outage) {
            throw new ManagedSessionAppendUnsettledError(
              new Error('store still unavailable during settle'),
            );
          }
          landedSettleCalls++;
          return 'landed';
        },
        async seal() {},
        async abort() {},
      };

      const authority = await openAuthorityWithFirstActivation(
        journal,
        resources,
      );
      await authority.releaseActivation();

      // Activation B lands durably at epoch 2, while the store outage leaves
      // its append unsettled past the inline resume budget.
      outage = true;
      const installB = authority.installActivation({
        activationId: 'act-b',
        workerId: 'worker-b',
        leaseDurationMs: 60_000,
      });
      await runUntilSettledWithFakeTimers(installB);
      await expect(installB).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(authority.currentActivation?.activationId).toBe('act-a');
      expect(authority.currentActivation?.epoch).toBe(1);
      expect(authority.currentActivation?.phase).toBe('released');

      // Store recovers; installActivation(C) must settle act-b@2 BEFORE
      // computing epoch and publishing act-c's install body, so act-c lands at 3.
      outage = false;
      const installedC = await authority.installActivation({
        activationId: 'act-c',
        workerId: 'worker-c',
        leaseDurationMs: 60_000,
      });
      expect(landedSettleCalls).toBe(1);
      expect(installedC).toEqual({ activationId: 'act-c', epoch: 3 });
      expect(authority.currentActivation?.activationId).toBe('act-c');
      expect(authority.currentActivation?.epoch).toBe(3);

      const installBodies = resources.published
        .filter((entry) => entry.ref.kind === 'managed-activation-install')
        .map(
          (entry) =>
            JSON.parse(entry.bytes.toString('utf8')) as {
              activationId: string;
              epoch: number;
            },
        );
      expect(installBodies.map((b) => [b.activationId, b.epoch])).toEqual([
        ['act-a', 1],
        ['act-b', 2],
        ['act-c', 3],
      ]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('settles an unsettled compact activation renewal before releaseActivation publishes its boundary', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    try {
      const resources = createMemoryResourceStore();
      const settledExpiresAt = 1_790_000_240_000;
      let compactRenewalCalls = 0;
      const journal: ManagedSessionJournalHandle = {
        sessionKey: SESSION_KEY,
        writerSealed: false,
        async read() {
          return emptyScan();
        },
        async appendTransaction() {},
        async settleAppend() {
          return 'landed';
        },
        async renewActivation(request): Promise<ManagedSessionActivationLease> {
          compactRenewalCalls++;
          if (compactRenewalCalls === 1) {
            throw new ManagedSessionAppendUnsettledError(
              new Error('lost ack for compact renewActivation'),
            );
          }
          return {
            activationId: request.activationId,
            epoch: request.epoch,
            renewalSeq: request.renewalSeq,
            expiresAt: settledExpiresAt,
          };
        },
        async seal() {},
        async abort() {},
      };
      const authority = await openAuthorityWithFirstActivation(
        journal,
        resources,
      );

      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(authority.currentActivation?.renewalSeq).toBe(0);

      await authority.releaseActivation();
      expect(compactRenewalCalls).toBe(2);
      expect(authority.currentActivation?.phase).toBe('released');
      expect(authority.currentActivation?.expiresAt).toBe(settledExpiresAt);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('drops a duplicate legacy renewActivation via its in-queue hold after an unsettled renewal lands', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    try {
      const resources = createMemoryResourceStore();
      let outage = false;
      let landedSettleCalls = 0;
      const operations: string[] = [];
      const journal: ManagedSessionJournalHandle = {
        sessionKey: SESSION_KEY,
        writerSealed: false,
        async read() {
          return emptyScan();
        },
        async appendTransaction(_records, parsed) {
          const op = parsed?.marker.operation ?? 'unknown';
          operations.push(op);
          if (outage && op === 'renewActivation') {
            throw new ManagedSessionAppendUnsettledError(
              new Error('lost ack for legacy renewActivation'),
            );
          }
        },
        async settleAppend() {
          if (outage) {
            throw new ManagedSessionAppendUnsettledError(
              new Error('store still unavailable during settle'),
            );
          }
          landedSettleCalls++;
          return 'landed';
        },
        async seal() {},
        async abort() {},
      };
      const authority = await openAuthorityWithFirstActivation(
        journal,
        resources,
      );

      outage = true;
      const firstRenewal = authority.renewActivation({
        leaseDurationMs: 120_000,
      });
      await runUntilSettledWithFakeTimers(firstRenewal);
      await expect(firstRenewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(authority.currentActivation?.renewalSeq).toBe(0);

      outage = false;
      const second = await authority.renewActivation({
        leaseDurationMs: 120_000,
      });
      expect(landedSettleCalls).toBe(1);
      // Settling applied renewalSeq 1, so the second call's in-queue hold
      // (live.renewalSeq === current.renewalSeq) skips a duplicate commit.
      expect(second).toBeUndefined();
      expect(authority.currentActivation?.renewalSeq).toBe(1);
      expect(operations.filter((op) => op === 'renewActivation')).toHaveLength(
        1,
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
