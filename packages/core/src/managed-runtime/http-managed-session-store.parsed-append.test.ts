/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import {
  describeParsedTransaction,
  describeTransaction,
} from './http-managed-session-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  scanManagedSessionJournal,
  type ManagedSessionJournalHandle,
  type ManagedSessionParsedTransaction,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-parsed',
  workspaceId: 'workspace-parsed',
  sessionId: '550e8400-e29b-41d4-a716-446655440077',
};

interface Append {
  readonly records: readonly unknown[];
  readonly parsed?: ManagedSessionParsedTransaction;
}

class RecordingJournal implements ManagedSessionJournalHandle {
  readonly sessionKey = SESSION_KEY;
  readonly appends: Append[] = [];
  readonly lines: string[] = [];
  writerSealed = false;
  /** Fails the next append with an unknown outcome that settles as absent. */
  loseNextAppend = false;

  async read() {
    return scanManagedSessionJournal(
      Buffer.from(this.lines.map((line) => `${line}\n`).join(''), 'utf8'),
      this.sessionKey,
    );
  }

  async appendTransaction(
    records: readonly unknown[],
    parsed?: ManagedSessionParsedTransaction,
  ): Promise<void> {
    this.appends.push({ records, parsed });
    if (this.loseNextAppend) {
      this.loseNextAppend = false;
      throw new ManagedSessionAppendUnsettledError(new Error('lost'));
    }
    for (const record of records) this.lines.push(JSON.stringify(record));
  }

  async settleAppend(): Promise<'landed' | 'absent'> {
    return 'absent';
  }

  async seal(): Promise<void> {
    this.writerSealed = true;
  }

  async abort(): Promise<void> {}
}

function resources(): ManagedSessionResourceStore & {
  ref(kind: string): ManagedSessionDurableRef;
} {
  const blobs = new Map<string, Buffer>();
  const put = (kind: string, bytes: Buffer, resourceId?: string) => {
    const id = resourceId ?? `res_${randomUUID()}`;
    blobs.set(id, bytes);
    return {
      resourceId: id,
      kind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  return {
    async publish(kind, bytes, resourceId) {
      return put(kind, Buffer.from(bytes), resourceId);
    },
    async read(ref) {
      return blobs.get(ref.resourceId)!;
    },
    ref: (kind) => put(kind, Buffer.from(`{"kind":"${kind}"}`, 'utf8')),
  };
}

async function authorityWith(journal: RecordingJournal) {
  const store = resources();
  const authority = await LocalManagedSessionAuthority.open({
    journal,
    sessionKey: SESSION_KEY,
    cwd: '/workspace',
    version: '0.29.2',
    resources: store,
    create: {
      definitionRef: store.ref('managed-definition'),
      rootSnapshotRef: store.ref('managed-snapshot'),
      createdBy: 'test',
    },
  });
  await authority.installActivation({
    activationId: 'act-1',
    workerId: 'worker-1',
    leaseDurationMs: 60_000,
  });
  const submit = (id: string) =>
    authority.submitInput(
      {
        operation: 'submitInput',
        commandId: id,
        sessionKey: SESSION_KEY,
        contentDigest: createHash('sha256').update(id).digest('hex'),
      },
      {
        inputId: id,
        turnId: id,
        source: 'hosted-harness',
        contentRef: store.ref('managed-input'),
        admissionRef: store.ref('managed-admission'),
        deadline: null,
        wakeReason: 'input',
      },
    );
  return { authority, submit };
}

function bodies(records: readonly unknown[]): unknown[] {
  return records.map(
    (record) => (record as { managedSession: unknown }).managedSession,
  );
}

function encode(records: readonly unknown[]): Buffer {
  return Buffer.from(
    records.map((record) => `${JSON.stringify(record)}\n`).join(''),
    'utf8',
  );
}

describe('appending a transaction with the bodies the authority parsed', () => {
  it('hands the journal its parsed bodies and the digest the next marker extends', async () => {
    const journal = new RecordingJournal();
    const { submit } = await authorityWith(journal);
    await submit('turn-1');

    expect(journal.appends[0]!.parsed).toBeUndefined();
    const transactions = journal.appends.slice(1);
    expect(transactions).toHaveLength(2);
    for (const { records, parsed } of transactions) {
      const found = bodies(records);
      expect(parsed!.events).toHaveLength(records.length - 1);
      parsed!.events.forEach((event, index) =>
        expect(found[index]).toBe(event),
      );
      expect(found.at(-1)).toBe(parsed!.marker);
      expect(parsed!.commitDigest).toBe(
        managedToolDigest(
          parsed!.marker,
          MANAGED_SESSION_LIMITS.maxCommitMarkerBytes,
        ),
      );
    }
    expect(transactions[1]!.parsed!.marker.previousCommitDigest).toBe(
      transactions[0]!.parsed!.commitDigest,
    );
  });

  it('resubmits the same parsed bodies when a lost append settles as absent', async () => {
    const journal = new RecordingJournal();
    const { submit } = await authorityWith(journal);
    journal.loseNextAppend = true;
    await submit('turn-1');
    await submit('turn-2');

    const [lost, resent, next] = journal.appends.slice(-3);
    expect(resent!.records).toBe(lost!.records);
    expect(resent!.parsed).toEqual(lost!.parsed);
    expect(next!.parsed!.marker.previousCommitDigest).toBe(
      resent!.parsed!.commitDigest,
    );
  });

  it('describes the transaction exactly as the raw records do', async () => {
    const journal = new RecordingJournal();
    const { submit } = await authorityWith(journal);
    await submit('turn-1');

    for (const { records, parsed } of journal.appends.slice(1)) {
      const bytes = encode(records);
      expect(
        describeParsedTransaction(records, parsed!, bytes, 1, SESSION_KEY),
      ).toEqual(describeTransaction(records, bytes, 1, SESSION_KEY));
    }
  });

  it('refuses a record whose body is not the object the authority parsed', async () => {
    const journal = new RecordingJournal();
    const { submit } = await authorityWith(journal);
    await submit('turn-1');
    const { records, parsed } = journal.appends.at(-1)!;
    const copy = (index: number) =>
      records.map((record, at) =>
        at === index ? structuredClone(record) : record,
      );

    for (const changed of [copy(0), copy(records.length - 1)]) {
      expect(() =>
        describeParsedTransaction(
          changed,
          parsed!,
          encode(changed),
          1,
          SESSION_KEY,
        ),
      ).toThrow('does not carry the body the authority parsed');
    }
  });

  it.each([
    [
      'byte',
      () => 'x'.repeat(MANAGED_SESSION_LIMITS.maxEventBytes),
      `record exceeds ${MANAGED_SESSION_LIMITS.maxEventBytes} UTF-8 bytes.`,
    ],
    [
      'depth',
      () => {
        let nested: unknown = 'leaf';
        for (
          let depth = 0;
          depth < MANAGED_SESSION_LIMITS.maxJsonDepth;
          depth++
        )
          nested = [nested];
        return nested;
      },
      `record exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
    ],
  ])(
    'keeps the record %s limit the raw records enforce',
    async (_, oversized, message) => {
      const journal = new RecordingJournal();
      const { submit } = await authorityWith(journal);
      await submit('turn-1');
      const { records, parsed } = journal.appends.at(-1)!;
      const changed = records.map((record, index) =>
        index === 0 ? { ...(record as object), extra: oversized() } : record,
      );
      const bytes = encode(changed);

      expect(() => describeTransaction(changed, bytes, 1, SESSION_KEY)).toThrow(
        new ManagedSessionRecordError(message),
      );
      expect(() =>
        describeParsedTransaction(changed, parsed!, bytes, 1, SESSION_KEY),
      ).toThrow(new ManagedSessionRecordError(message));
    },
  );
});
