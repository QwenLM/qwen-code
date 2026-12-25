/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Zlib from 'node:zlib';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionEventLog,
  isOutlinedManagedSessionEvent,
  outlineManagedSessionEvent,
} from './managed-session-event-log.js';
import {
  createManagedSessionEventInterner,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
} from './managed-session-records.js';
import {
  scanManagedSessionJournal,
  type ManagedSessionJournalHandle,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';

const { inflate } = vi.hoisted(() => ({ inflate: vi.fn() }));
vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof Zlib>();
  return {
    ...actual,
    inflateRawSync: (...args: Parameters<typeof actual.inflateRawSync>) => {
      inflate();
      return actual.inflateRawSync(...args);
    },
  };
});

const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const subject = {
  type: 'activation' as const,
  scopeId: 'activation',
  activationId: 'activation',
  epoch: 1,
};
const reference: ManagedSessionDurableRef = {
  resourceId: 'resource',
  kind: 'test-resource',
  schemaVersion: 1,
  byteLength: 4,
  digest: 'b'.repeat(64),
};

beforeEach(() => inflate.mockClear());

describe('ManagedSessionEventLog', () => {
  // Every third sequence is missing, as after deltas were evicted.
  const events = Array.from({ length: 400 }, (_, index) => index + 1)
    .filter((sequence) => sequence % 3 !== 0)
    .map(
      (sequence): ManagedSessionEvent => ({
        v: 1,
        sequence,
        eventId: `event-${sequence}`,
        sessionKey,
        kind: 'message.committed',
        occurredAt: sequence,
        ...(sequence % 2 ? { subject } : {}),
        payload: { messageId: `m-${sequence}`, text: 'é\u2028\ud800' },
      }),
    );
  const filled = () => {
    const interner = createManagedSessionEventInterner(sessionKey);
    interner.subject(subject);
    const log = new ManagedSessionEventLog(interner);
    for (const event of events) log.push(event);
    return log;
  };

  it('answers every read as the uncompressed events would', () => {
    const log = filled();
    const sealed = log.seal(Infinity);
    expect(sealed).toEqual(events.slice(0, 192));
    expect(log.sealedThrough).toBe(sealed.at(-1)!.sequence);
    expect(log.range(1, Infinity)).toEqual(events);
    for (const [from, to, limit] of [
      [1, 400, 10],
      [90, 100, Infinity],
      [96, 97, Infinity],
      [280, 295, Infinity],
      [280, 295, 3],
      [399, 400, Infinity],
      [500, 600, Infinity],
      [3, 3, Infinity],
    ] as const) {
      expect(log.range(from, to, limit)).toEqual(
        events
          .filter(({ sequence }) => sequence >= from && sequence <= to)
          .slice(0, limit),
      );
    }
    for (const sequence of [1, 97, 288, 289, 400]) {
      const event = events.find((entry) => entry.sequence === sequence);
      expect(log.byId(`event-${sequence}`)).toEqual(event);
      expect(log.findLast((entry) => entry.sequence <= sequence)).toEqual(
        events.findLast((entry) => entry.sequence <= sequence),
      );
    }
    expect(log.byId('event-3')).toBeUndefined();
  });

  it('shares the Session key and activation subject of decoded events', () => {
    const log = filled();
    log.seal(Infinity);
    const [first] = log.range(1, 1);
    expect(first).not.toBe(events[0]);
    expect(first!.sessionKey).toBe(sessionKey);
    expect(first!.subject).toBe(subject);
  });

  it('decodes only the blocks a read reaches', () => {
    const log = filled();
    log.seal(Infinity);
    log.range(log.sealedThrough + 1, Infinity);
    log.findLast((event) => event.sequence === 400);
    log.byId('event-400');
    log.byId('event-never-committed');
    expect(inflate).not.toHaveBeenCalled();
    log.range(1, Infinity, 5);
    expect(inflate).toHaveBeenCalledTimes(1);
  });

  it('finds an event whose ID hash an older block also holds', () => {
    // These two IDs have the same 32-bit hash.
    const [older, newer] = ['event-c329599', 'event-c532382'];
    const log = new ManagedSessionEventLog(
      createManagedSessionEventInterner(sessionKey),
    );
    for (const [index, event] of events.entries()) {
      const eventId = { 0: older, 100: newer }[index] ?? event.eventId;
      log.push({ ...event, eventId });
    }
    log.seal(Infinity);
    expect(log.byId(newer)?.sequence).toBe(events[100]!.sequence);
    expect(inflate).toHaveBeenCalledTimes(2);
    expect(log.byId(older)?.sequence).toBe(events[0]!.sequence);
  });

  it('compresses nothing from the given sequence on', () => {
    const log = filled();
    // The second block ends at sequence 191.
    expect(log.seal(191)).toHaveLength(64);
    expect(log.seal(192)).toHaveLength(64);
    log.remove(events.slice(130, 140));
    expect(log.range(1, Infinity)).toEqual([
      ...events.slice(0, 130),
      ...events.slice(140),
    ]);
  });
});

describe('compressed authority history', () => {
  function makeJournal(readsEvents: boolean) {
    const lines: string[] = [];
    const scan = () =>
      scanManagedSessionJournal(Buffer.from(lines.join('')), sessionKey);
    const journal: ManagedSessionJournalHandle = {
      sessionKey,
      read: async () => scan(),
      async appendTransaction(records) {
        for (const record of records) lines.push(`${JSON.stringify(record)}\n`);
      },
      ...(readsEvents && {
        readCommittedEvents: async ({ afterSequence = 0, limit = 100 }) =>
          scan()
            .events.filter((event) => event.sequence > afterSequence)
            .slice(0, limit),
      }),
      writerSealed: false,
      seal: async () => {},
      abort: async () => {},
    };
    return journal;
  }
  const blobs = new Map<string, Buffer>();
  const resources: ManagedSessionResourceStore = {
    async publish(kind, bytes, resourceId = `resource-${blobs.size}`) {
      blobs.set(resourceId, bytes);
      return {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    read: async (ref) => blobs.get(ref.resourceId)!,
  };
  const open = (journal: ManagedSessionJournalHandle) =>
    LocalManagedSessionAuthority.open({
      journal,
      resources,
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      create: {
        definitionRef: reference,
        rootSnapshotRef: reference,
        createdBy: 'test',
      },
    });

  /** Each Turn commits an input, its wake, a delta, a receipt and a settle. */
  async function session(readsEvents = true) {
    const journal = makeJournal(readsEvents);
    const authority = await open(journal);
    const activation = await authority.installActivation({
      activationId: 'activation',
      workerId: 'worker',
      leaseDurationMs: 60_000,
    });
    const append = (
      kind: ManagedSessionEvent['kind'],
      id: string,
      payload: Record<string, unknown>,
    ) =>
      authority.appendExecutionEvent(
        {
          operation: kind,
          commandId: id,
          sessionKey,
          contentDigest: reference.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: id,
          sessionKey,
          kind,
          occurredAt: sequence,
          ...(kind === 'tool.receipt' ? {} : { subject }),
          payload: payload as ManagedSessionEvent['payload'],
        }),
        kind === 'tool.receipt'
          ? { class: 'trusted_entry' }
          : { class: 'harness', activation },
      );
    const start = async (turnId: string) => {
      await authority.submitInput(
        {
          operation: 'submitInput',
          commandId: turnId,
          sessionKey,
          contentDigest: reference.digest,
        },
        {
          inputId: turnId,
          turnId,
          source: 'hosted-harness',
          contentRef: reference,
          admissionRef: reference,
          deadline: null,
          wakeReason: 'input',
        },
      );
      await append('message.delta', `delta:${turnId}`, {
        messageId: `message:${turnId}`,
        turnId,
        role: 'assistant',
        text: 'partial',
      });
    };
    const settle = async (turnId: string) => {
      await append('tool.receipt', `receipt:${turnId}`, {
        executionCallId: `call:${turnId}`,
        toolOutcomeRef: reference,
        resultRef: reference,
        resources: [reference],
        historyRevision: authority.committedSequence + 1,
      });
      await append('turn.settled', `settled:${turnId}`, {
        turnId,
        outcome: 'completed',
        stopReason: 'end_turn',
        resultRef: await resources.publish(
          'managed-turn-result',
          Buffer.from(
            JSON.stringify({
              uuid: `result-${turnId}`,
              parentUuid: null,
              sessionId: sessionKey.sessionId,
              timestamp: new Date(0).toISOString(),
              type: 'system',
              subtype: 'turn_result',
              cwd: '/workspace',
              version: 'test',
              systemPayload: {
                promptId: turnId,
                state: 'completed',
                stopReason: 'end_turn',
                endedAt: 0,
              },
            }),
          ),
        ),
        usageRef: null,
        pendingOwnersRef: null,
      });
    };
    const run = async (from: number, to: number) => {
      for (let turn = from; turn <= to; turn++) {
        await start(`turn-${turn}`);
        await settle(`turn-${turn}`);
      }
    };
    return { journal, authority, start, settle, run };
  }

  it('reads old events back exactly as a cold open holds them', async () => {
    const { journal, authority, run } = await session();
    await run(1, 60);
    // Opening compresses nothing, so this copy still holds every object.
    const cold = await open(journal);
    const through = authority.committedSequence;
    const whole = cold.eventsInSequenceRange(1, through);
    expect(inflate).not.toHaveBeenCalled();

    expect(authority.eventsInSequenceRange(1, through)).toEqual(whole);
    expect(inflate).toHaveBeenCalled();
    expect(authority.readEvents({ limit: 7 })).toEqual(whole.slice(0, 7));
    expect(authority.committedEvent('settled:turn-1')).toEqual(
      cold.committedEvent('settled:turn-1'),
    );
    expect(authority.committedReceipt('call:turn-1')).toEqual(
      cold.committedReceipt('call:turn-1'),
    );
    expect(authority.committedReceipt('call:turn-1')).toBeDefined();
    expect(authority.hasSessionContent).toBe(true);
    // Deltas were evicted, not compressed, and still come from the Store.
    expect(await authority.readCommittedEvents({ limit: 8 })).toEqual(
      await cold.readCommittedEvents({ limit: 8 }),
    );
  });

  it('outlines the history without decoding it', async () => {
    const { authority, run } = await session();
    await run(1, 60);
    const through = authority.committedSequence;
    const outlines = [20, 150, through].map((sequence) => [
      sequence,
      authority.eventOutline(sequence),
    ]) as Array<[number, ReturnType<typeof authority.eventOutline>]>;
    expect(authority.hasCommittedEvent('settled:turn-61')).toBe(false);
    expect(
      authority.findLastEvent((event) => event.kind === 'input.accepted')
        ?.payload['turnId'],
    ).toBe('turn-60');
    expect(inflate).not.toHaveBeenCalled();
    for (const [sequence, outline] of outlines) {
      expect(outline.map((event) => outlineManagedSessionEvent(event))).toEqual(
        authority
          .eventsInSequenceRange(1, sequence)
          .filter(isOutlinedManagedSessionEvent)
          .map((event) => outlineManagedSessionEvent(event)),
      );
    }
    expect(inflate).toHaveBeenCalled();
  });

  it('keeps everything from the oldest unsettled Turn on uncompressed', async () => {
    const { authority, start, settle, run } = await session();
    await start('older-turn');
    await run(1, 30);
    await start('newer-turn');
    await run(31, 60);
    const through = authority.committedSequence;
    expect(authority.committedEvent('delta:older-turn')).toBeDefined();
    authority.eventsInSequenceRange(1, through);
    expect(inflate).not.toHaveBeenCalled();

    await settle('older-turn');
    expect(authority.committedEvent('delta:older-turn')).toBeUndefined();
    const newer = authority.committedEvent('delta:newer-turn');
    expect(newer).toBeDefined();
    authority.eventsInSequenceRange(newer!.sequence, through);
    expect(inflate).not.toHaveBeenCalled();
    authority.eventsInSequenceRange(1, through);
    expect(inflate).toHaveBeenCalled();

    await settle('newer-turn');
    expect(authority.committedEvent('delta:newer-turn')).toBeUndefined();
  });

  it('compresses nothing when the journal cannot read events back', async () => {
    const { authority, run } = await session(false);
    await run(1, 60);
    authority.eventsInSequenceRange(1, authority.committedSequence);
    expect(inflate).not.toHaveBeenCalled();
  });
});
