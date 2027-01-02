/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_FORMAT_VERSION,
  ManagedSessionRecordError,
  createManagedSessionEventInterner,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  decodeManagedSessionJournalLine,
  managedSessionCommandKey,
  scanManagedSessionJournal,
  scanManagedSessionJournalLines,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalScan,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';
import { authorityFingerprint as fingerprint } from './managed-recovery-image.test-helper.js';
import {
  decodeManagedRecoveryImage,
  encodeManagedRecoveryImage,
  type ManagedRecoveryImageBinding,
} from './managed-recovery-image.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-image',
  workspaceId: 'workspace-image',
  sessionId: '550e8400-e29b-41d4-a716-446655440077',
};
const MAX_ORDINARY = 4;

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function resourceStore(): ManagedSessionResourceStore & {
  putRef(kind: string, body: unknown): ManagedSessionDurableRef;
} {
  const blobs = new Map<string, Buffer>();
  const put = (kind: string, bytes: Buffer, id = `res_${randomUUID()}`) => {
    blobs.set(id, Buffer.from(bytes));
    return {
      resourceId: id,
      kind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: digestOf(bytes.toString('utf8')),
    };
  };
  return {
    async publish(kind, bytes, resourceId) {
      return put(kind, bytes, resourceId);
    },
    async read(ref) {
      const bytes = blobs.get(ref.resourceId);
      if (!bytes) throw new Error(`missing resource ${ref.resourceId}`);
      return bytes;
    },
    putRef(kind, body) {
      return put(kind, Buffer.from(JSON.stringify(body), 'utf8'));
    },
  };
}

/** A store-like journal whose `read()` can be replaced by a given scan. */
class Journal implements ManagedSessionJournalHandle {
  readonly sessionKey = SESSION_KEY;
  readonly lines: string[] = [];
  /** The line count after each committed transaction, by revision. */
  readonly boundaries: number[] = [0];
  writerSealed = false;

  constructor(private readonly scanOverride?: ManagedSessionJournalScan) {}

  text(lines = this.lines.length): Buffer {
    return Buffer.from(
      lines === 0 ? '' : this.lines.slice(0, lines).join('\n') + '\n',
      'utf8',
    );
  }

  async read(): Promise<ManagedSessionJournalScan> {
    return (
      this.scanOverride ?? scanManagedSessionJournal(this.text(), SESSION_KEY)
    );
  }

  async readCommittedEvents(): Promise<never> {
    throw new Error('not read in these tests');
  }

  async lookupTransaction(operation: string, commandId: string) {
    return scanManagedSessionJournal(this.text(), SESSION_KEY).transactions.get(
      managedSessionCommandKey(operation, commandId),
    );
  }

  async appendTransaction(records: readonly unknown[]): Promise<void> {
    for (const record of records) this.lines.push(JSON.stringify(record));
    const last = records.at(-1) as { subtype?: string } | undefined;
    if (
      last?.subtype === MANAGED_SESSION_COMMIT_SUBTYPE ||
      this.boundaries.length === 1
    )
      this.boundaries.push(this.lines.length);
  }

  async seal(): Promise<void> {
    this.writerSealed = true;
  }

  async abort(): Promise<void> {}
}

/**
 * Writes a history that exercises every eviction rule: settled and unsettled
 * delta Turns, a Turn that settles long after its deltas, a domain record,
 * and many more ordinary receipts than the bound keeps.
 */
type History = 'settled' | 'unsettled' | 'crossed';

async function writeHistory(history: History): Promise<{
  journal: Journal;
  resources: ReturnType<typeof resourceStore>;
}> {
  const resources = resourceStore();
  const journal = new Journal();
  const authority = await LocalManagedSessionAuthority.open({
    journal,
    sessionKey: SESSION_KEY,
    cwd: '/workspace',
    version: '0.29.2',
    resources,
    maxOrdinaryTransactions: MAX_ORDINARY,
    create: {
      definitionRef: resources.putRef('managed-definition', { v: 1 }),
      rootSnapshotRef: resources.putRef('managed-snapshot', { v: 1 }),
      createdBy: 'test',
    },
  });
  const activation = await authority.installActivation({
    activationId: 'act-image',
    workerId: 'worker-1',
    leaseDurationMs: 60_000,
  });
  const subject = {
    type: 'activation' as const,
    scopeId: activation.activationId,
    activationId: activation.activationId,
    epoch: activation.epoch,
  };
  const input = (turnId: string) =>
    authority.submitInput(
      {
        operation: 'submitInput',
        commandId: turnId,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf(turnId),
      },
      {
        inputId: turnId,
        turnId,
        source: 'hosted-harness',
        contentRef: resources.putRef('managed-input', { text: turnId }),
        admissionRef: resources.putRef('managed-admission', {
          promptId: turnId,
        }),
        deadline: null,
        wakeReason: 'input',
      },
    );
  const delta = (turnId: string, index: number) => {
    const commandId = `delta_${turnId}_${index}`;
    return authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf(commandId),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: commandId,
        sessionKey: SESSION_KEY,
        kind: 'message.delta',
        occurredAt: 1_000 + sequence,
        subject,
        payload: {
          messageId: `msg_${turnId}`,
          turnId,
          role: 'assistant',
          text: `${turnId}-${index}`,
        },
      }),
      { class: 'harness', activation },
    );
  };
  const settle = (turnId: string) =>
    authority.appendExecutionEvent(
      {
        operation: 'settleTurn',
        commandId: `settle_${turnId}`,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf(`settle_${turnId}`),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: `turn:${turnId}`,
        sessionKey: SESSION_KEY,
        kind: 'turn.settled',
        occurredAt: 1_000 + sequence,
        subject,
        payload: {
          turnId,
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef: resources.putRef('managed-turn-result', {
            uuid: randomUUID(),
            parentUuid: null,
            sessionId: SESSION_KEY.sessionId,
            timestamp: new Date(0).toISOString(),
            type: 'system',
            subtype: 'turn_result',
            cwd: '/workspace',
            version: '0.29.2',
            systemPayload: {
              promptId: turnId,
              state: 'completed',
              stopReason: 'end_turn',
              endedAt: 0,
            },
          }),
          usageRef: null,
          pendingOwnersRef: null,
        },
      }),
      { class: 'harness', activation },
    );

  await authority.commitDomainRecord(
    {
      operation: 'setMetadata',
      commandId: 'meta-1',
      sessionKey: SESSION_KEY,
      contentDigest: digestOf('meta-1'),
    },
    { domain: 'session_metadata', content: { title: 'Image' } },
    { class: 'trusted_entry' },
  );
  await input('turn-1');
  for (let index = 0; index < 3; index++) await delta('turn-1', index);
  await settle('turn-1');
  // turn-2 streams now and settles only after several later Turns, so cuts
  // in between keep its deltas and receipts beyond the ordinary bound.
  await input('turn-2');
  for (let index = 0; index < 3; index++) await delta('turn-2', index);
  for (let turn = 3; turn <= 9; turn++) {
    await input(`turn-${turn}`);
    // A later Turn whose deltas are evicted first: restore must keep the
    // highest evicted delta, not the last one it evicts.
    if (history === 'crossed' && turn === 3) {
      await delta('turn-3', 0);
      await settle('turn-3');
    }
  }
  await settle('turn-2');
  if (history === 'crossed') return { journal, resources };
  // Settling right after the deltas lets the full history's newest receipts
  // reach back past them, which only an image that kept them can match.
  await input('turn-10');
  for (let index = 0; index < 2; index++) await delta('turn-10', index);
  await settle('turn-10');
  if (history === 'unsettled') {
    await input('turn-11');
    await delta('turn-11', 0);
  }
  return { journal, resources };
}

function bindingAt(scan: ManagedSessionJournalScan, revision: number) {
  return {
    coveredJournalRevision: revision,
    committedSequence: scan.committed,
    lastCommitDigest: scan.lastMarkerDigest!,
    activationEpoch: scan.activation?.epoch ?? 0,
    latestCheckpointResourceId: null,
  } satisfies ManagedRecoveryImageBinding;
}

/** Restores image + tail exactly as the HTTP reader assembles it. */
function restoreFromImage(
  journal: Journal,
  imageScan: ManagedSessionJournalScan,
  revision: number,
): ManagedSessionJournalScan {
  const binding = bindingAt(imageScan, revision);
  const bytes = encodeManagedRecoveryImage(
    imageScan,
    binding,
    [],
    MAX_ORDINARY,
  );
  const image = decodeManagedRecoveryImage(bytes, SESSION_KEY, binding);
  const intern = createManagedSessionEventInterner(SESSION_KEY);
  const tail = journal.lines
    .slice(journal.boundaries[revision])
    .map((line) => decodeManagedSessionJournalLine(line, intern));
  return scanManagedSessionJournalLines(tail, SESSION_KEY, image.scan);
}

function open(journal: Journal, resources: ManagedSessionResourceStore) {
  return LocalManagedSessionAuthority.open({
    journal,
    sessionKey: SESSION_KEY,
    cwd: '/workspace',
    version: '0.29.2',
    resources,
    maxOrdinaryTransactions: MAX_ORDINARY,
  });
}

describe('Managed recovery image', () => {
  it.each(['settled', 'unsettled', 'crossed'] as const)(
    'restores the authority of a full replay from an image at every revision (%s history)',
    async (history) => {
      const { journal, resources } = await writeHistory(history);
      const expected = fingerprint(await open(journal, resources));
      const last = journal.boundaries.length - 1;
      expect(last).toBeGreaterThan(MAX_ORDINARY * 3);
      for (let revision = 2; revision <= last; revision++) {
        const prefix = scanManagedSessionJournal(
          journal.text(journal.boundaries[revision]),
          SESSION_KEY,
        );
        const restored = restoreFromImage(journal, prefix, revision);
        const authority = await open(new Journal(restored), resources);
        expect(fingerprint(authority), `image at revision ${revision}`).toEqual(
          expected,
        );
      }
    },
  );

  it.each(['settled', 'unsettled', 'crossed'] as const)(
    'restores the same authority from an image built on an earlier image (%s history)',
    async (history) => {
      const { journal, resources } = await writeHistory(history);
      const expected = fingerprint(await open(journal, resources));
      const last = journal.boundaries.length - 1;
      for (let first = 2; first < last; first++) {
        const prefix = scanManagedSessionJournal(
          journal.text(journal.boundaries[first]),
          SESSION_KEY,
        );
        for (let second = first + 1; second <= last; second += 3) {
          // The writer's state at a later seal: the first image plus the
          // transactions committed since, cut at the second revision.
          const intern = createManagedSessionEventInterner(SESSION_KEY);
          const binding = bindingAt(prefix, first);
          const base = decodeManagedRecoveryImage(
            encodeManagedRecoveryImage(prefix, binding, [], MAX_ORDINARY),
            SESSION_KEY,
            binding,
          ).scan;
          const committed = scanManagedSessionJournalLines(
            journal.lines
              .slice(journal.boundaries[first], journal.boundaries[second])
              .map((line) => decodeManagedSessionJournalLine(line, intern)),
            SESSION_KEY,
            base,
          );
          const restored = restoreFromImage(journal, committed, second);
          const authority = await open(new Journal(restored), resources);
          expect(
            fingerprint(authority),
            `images at revisions ${first} and ${second}`,
          ).toEqual(expected);
        }
      }
    },
  );

  it('refuses an image that disagrees with its descriptor', async () => {
    const { journal } = await writeHistory('unsettled');
    const scan = scanManagedSessionJournal(journal.text(), SESSION_KEY);
    const revision = journal.boundaries.length - 1;
    const binding = bindingAt(scan, revision);
    const bytes = encodeManagedRecoveryImage(scan, binding, [], MAX_ORDINARY);
    expect(() =>
      decodeManagedRecoveryImage(bytes, SESSION_KEY, {
        ...binding,
        committedSequence: binding.committedSequence + 1,
      }),
    ).toThrow(ManagedSessionRecordError);
    expect(() =>
      decodeManagedRecoveryImage(
        bytes,
        { ...SESSION_KEY, sessionId: 'another-session' },
        binding,
      ),
    ).toThrow(ManagedSessionRecordError);
    const image = JSON.parse(bytes.toString('utf8'));
    image.events.reverse();
    expect(() =>
      decodeManagedRecoveryImage(
        Buffer.from(JSON.stringify(image)),
        SESSION_KEY,
        binding,
      ),
    ).toThrow(/out of sequence order/);
    image.events.reverse();
    for (const anchors of [
      [[1, 0]],
      [[0, 1]],
      [[binding.committedSequence + 1, 1]],
      [
        [1, 1],
        [1, 2],
      ],
      [[1, 1, 2]],
    ]) {
      expect(() =>
        decodeManagedRecoveryImage(
          Buffer.from(JSON.stringify({ ...image, anchors })),
          SESSION_KEY,
          binding,
        ),
      ).toThrow(/invalid revision anchors/);
    }
    expect(() =>
      decodeManagedRecoveryImage(
        Buffer.from(
          JSON.stringify({
            ...image,
            streamedDeltaFirstSequence: [['msg_turn-1', 1, 2]],
          }),
        ),
        SESSION_KEY,
        binding,
      ),
    ).toThrow(/invalid streamed delta/);
    image.events[1].payload.unexpected = true;
    expect(() =>
      decodeManagedRecoveryImage(
        Buffer.from(JSON.stringify(image)),
        SESSION_KEY,
        binding,
      ),
    ).toThrow(ManagedSessionRecordError);
  });
});
