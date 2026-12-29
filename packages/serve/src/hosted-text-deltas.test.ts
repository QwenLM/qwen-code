/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { MANAGED_SESSION_LIMITS } from '@qwen-code/qwen-code-core/utils/managed-session-format.js';
import {
  EPHEMERAL_DELTA_BUFFER_MAX_BYTES,
  HostedPromptDeltaBuffer,
} from './hosted-ephemeral-deltas.js';
import { HostedTextDeltaStream } from './hosted-text-deltas.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';

async function openSession(root: string) {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const resourceStore = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  return openManagedSession({
    runtimeBaseDir: root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey,
    cwd: root,
    version: 'hosted-harness/1',
    workerId: 'boot-1',
    activationLeaseDurationMs: 60_000,
    journalStore: new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
    }),
    resourceStore,
    create: {
      definitionRef: await resourceStore.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({ engine: 'managed', sessionId: SESSION_ID }),
        ),
      ),
      rootSnapshotRef: await resourceStore.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: root })),
      ),
      createdBy: 'hosted-harness',
    },
    requireNew: true,
  });
}

describe('HostedTextDeltaStream', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-deltas-test-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('commits text as activation-scoped message.delta events', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('Hello, ');
      await stream.delta('world');
      const messageId = await stream.takeMessageId();
      expect(messageId).toBeDefined();
      expect(await stream.takeMessageId()).toBeUndefined();
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.payload['text'])).toEqual([
        'Hello, ',
        'world',
      ]);
      for (const event of events) {
        expect(event.payload['messageId']).toBe(messageId);
        expect(event.payload['turnId']).toBe('turn-1');
        expect(event.subject?.type).toBe('activation');
        expect(
          event.subject?.type === 'activation'
            ? event.subject.activationId
            : undefined,
        ).toBe(session.activation.activationId);
      }
    } finally {
      await session.close();
    }
  });

  it('splits chunks beyond the journal text limit', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const text = 'x'.repeat(MANAGED_SESSION_LIMITS.maxTextBytes + 1);
      await stream.delta(text);
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events).toHaveLength(2);
      expect(
        Buffer.byteLength(String(events[0]!.payload['text']), 'utf8'),
      ).toBeLessThanOrEqual(3072);
      expect(events.map((event) => event.payload['text']).join('')).toBe(text);
    } finally {
      await session.close();
    }
  });

  it('splits multi-byte chunks within the byte cap and rejoins exactly', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const input = '好'.repeat(2000);
      await stream.delta(input);
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.length).toBeGreaterThan(1);
      for (const event of events) {
        expect(
          Buffer.byteLength(String(event.payload['text']), 'utf8'),
        ).toBeLessThanOrEqual(3072);
      }
      expect(events.map((event) => event.payload['text']).join('')).toBe(input);
    } finally {
      await session.close();
    }
  });

  it('commits model text with newlines and tabs verbatim', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('line one\nline two');
      await stream.delta('\tindented\r\n');
      await stream.flush();
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.map((event) => event.payload['text']).join('')).toBe(
        'line one\nline two\tindented\r\n',
      );
    } finally {
      await session.close();
    }
  });

  it('assigns a fresh messageId per model message', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('first');
      const first = await stream.takeMessageId();
      await stream.delta('second');
      const second = await stream.takeMessageId();
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(first).not.toBe(second);
      const ids = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta')
        .map((event) => event.payload['messageId']);
      expect(ids).toEqual([first, second]);
    } finally {
      await session.close();
    }
  });

  it('bounds wake command identities without changing message identities', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(
        session,
        `wake-recovery:${'a'.repeat(64)}`,
      );
      await stream.delta('first');
      const first = await stream.takeMessageId();
      await stream.delta('second');
      const second = await stream.takeMessageId();
      const deltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(deltas).toHaveLength(2);
      expect(deltas.map((event) => event.payload['messageId'])).toEqual([
        first,
        second,
      ]);
      await stream.retractOriginal(first!, {
        sourceBootId: 'boot-1',
        sourceEventEpoch: 'epoch-1',
        sourceActivation: session.activation,
      });
      const commands = (
        await readFile(path.join(root, `${SESSION_ID}.jsonl`), 'utf8')
      )
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { managedSession?: Record<string, unknown> },
        )
        .map((record) => record.managedSession?.['commandId'])
        .filter(
          (id): id is string =>
            typeof id === 'string' && id.startsWith('assistant-'),
        );
      expect(commands).toHaveLength(3);
      expect(commands.every((id) => id.length <= 128)).toBe(true);
      expect(new Set(commands).size).toBe(3);
    } finally {
      await session.close();
    }
  });

  it('journals a retraction keyed by the first delta sequence and resets', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('orphaned ');
      await stream.delta('prefix');
      await stream.flush();
      const deltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(deltas).toHaveLength(2);

      await stream.retract();

      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(1);
      expect(retractions[0]!.payload['messageId']).toBe(
        deltas[0]!.payload['messageId'],
      );
      expect(retractions[0]!.payload['turnId']).toBe('turn-1');
      expect(retractions[0]!.payload['fromSequence']).toBe(deltas[0]!.sequence);
      expect(retractions[0]!.sequence).toBeGreaterThan(deltas[1]!.sequence);
      expect(retractions[0]!.subject?.type).toBe('activation');

      // The replay publishes under a fresh identity.
      await stream.delta('recovered');
      const recoveredId = await stream.takeMessageId();
      expect(recoveredId).toBeDefined();
      expect(recoveredId).not.toBe(deltas[0]!.payload['messageId']);
    } finally {
      await session.close();
    }
  });

  it('retracts nothing when nothing was published', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const before = session.authority.committedSequence;
      await stream.delta('');
      expect(await stream.takeMessageId()).toBeUndefined();
      expect(session.authority.committedSequence).toBe(before);
      await stream.retract();
      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(0);
    } finally {
      await session.close();
    }
  });
});

describe('HostedTextDeltaStream surrogate safety', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-deltas-test-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('never splits a surrogate pair across durable chunks', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const input = 'a'.repeat(3069) + '😀' + 'b'.repeat(4000);
      await stream.delta(input);
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.length).toBeGreaterThan(1);
      for (const event of events) {
        const text = event.payload['text'] as string;
        expect(
          text.charCodeAt(text.length - 1) >= 0xd800 &&
            text.charCodeAt(text.length - 1) <= 0xdbff,
        ).toBe(false);
        expect(
          text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff,
        ).toBe(false);
      }
      expect(events.map((event) => event.payload['text']).join('')).toBe(input);
    } finally {
      await session.close();
    }
  });
});

describe('HostedTextDeltaStream coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fakeStream(
    onFirstDelta?: () => void,
    buffer?: HostedPromptDeltaBuffer,
    onDelta?: () => void,
  ) {
    const commits: string[] = [];
    const append = vi.fn(async () => undefined as void);
    const session = {
      activation: { activationId: 'activation-1', epoch: 1 },
      authority: {
        sessionHeader: { sessionKey: {} },
        committedSequence: 1,
        appendExecutionEvent: async (
          _command: unknown,
          event: (sequence: number) => {
            kind: string;
            payload: { text?: string };
          },
        ) => {
          await append();
          const sequence = commits.length + 1;
          const { kind, payload } = event(sequence);
          commits.push(payload.text ?? kind);
          return { firstSequence: sequence };
        },
      },
    } as unknown as ManagedSession;
    return {
      commits,
      append,
      stream: new HostedTextDeltaStream(
        session,
        'turn-1',
        onFirstDelta,
        buffer,
        onDelta,
      ),
    };
  }

  /** Sends a chunk every 50 ms and returns when each commit happened. */
  async function commitTimes(
    durationMs: number,
    send: (text: string) => Promise<void>,
    count: () => number,
  ) {
    const times: number[] = [];
    let seen = count();
    for (let at = 0; at <= durationMs; at += 10) {
      if (at > 0) await vi.advanceTimersByTimeAsync(10);
      if (at % 50 === 0) await send('x');
      if (count() > seen) times.push(at);
      seen = count();
    }
    return times;
  }
  const paced = [
    0, 200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000, 2500, 3000, 3500,
    4000,
  ];

  it('widens the window after two seconds of each message', async () => {
    const { stream, commits } = fakeStream();
    const send = (text: string) => stream.delta(text);
    const count = () => commits.length;
    expect(await commitTimes(4000, send, count)).toEqual(paced);
    await stream.takeMessageId();
    expect(await commitTimes(4000, send, count)).toEqual(paced);
  });

  it('starts the answer at the short window after a long thought', async () => {
    const wake = vi.fn();
    const buffer = new HostedPromptDeltaBuffer();
    const { stream } = fakeStream(wake, buffer, wake);
    const count = () => wake.mock.calls.length;
    expect(
      await commitTimes(4000, (text) => stream.thought(text), count),
    ).toEqual(paced);
    await stream.flush();
    expect(
      await commitTimes(4000, (text) => stream.delta(text), count),
    ).toEqual(paced);
  });

  it('commits the first text at once and later text once per window', async () => {
    const { stream, commits } = fakeStream();
    await stream.delta('a');
    expect(commits).toEqual(['a']);
    await stream.delta('b');
    await vi.advanceTimersByTimeAsync(100);
    await stream.delta('c');
    await vi.advanceTimersByTimeAsync(99);
    expect(commits).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(1);
    expect(commits).toEqual(['a', 'bc']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not delay chunks slower than the window', async () => {
    const { stream, commits } = fakeStream();
    for (const text of ['a', 'b', 'c']) {
      await stream.delta(text);
      await vi.advanceTimersByTimeAsync(1);
      expect(commits.at(-1)).toBe(text);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(commits).toEqual(['a', 'b', 'c']);
  });

  it('joins text that arrives during a slow commit', async () => {
    const { stream, commits, append } = fakeStream();
    await stream.delta('a');
    let release!: () => void;
    append.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await stream.delta('b');
    await vi.advanceTimersByTimeAsync(500);
    for (const text of ['c', 'd', 'e']) {
      await stream.delta(text);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(commits).toEqual(['a']);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(commits).toEqual(['a', 'b', 'cde']);
  });

  it('waits for the commit of a full buffer', async () => {
    const { stream, commits } = fakeStream();
    await stream.delta('a');
    await stream.delta('b'.repeat(3071));
    expect(commits).toHaveLength(1);
    await stream.delta('c');
    expect(commits).toEqual(['a', `${'b'.repeat(3071)}c`]);
  });

  it('commits buffered text before it hands over the message ID', async () => {
    const { stream, commits } = fakeStream();
    await stream.delta('a');
    await stream.delta('tail');
    expect(await stream.takeMessageId()).toBeDefined();
    expect(commits).toEqual(['a', 'tail']);
    expect(vi.getTimerCount()).toBe(0);
    await stream.delta('next message');
    expect(commits).toEqual(['a', 'tail', 'next message']);
  });

  it('drops buffered text on a retraction', async () => {
    const { stream, commits } = fakeStream();
    await stream.delta('orphan');
    await stream.delta(' tail');
    await stream.retract();
    await stream.delta('replay');
    await vi.advanceTimersByTimeAsync(200);
    expect(commits).toEqual(['orphan', 'message.retracted', 'replay']);
  });

  it('retracts a commit that is still in flight', async () => {
    const { stream, commits, append } = fakeStream();
    await stream.delta('orphan');
    let release!: () => void;
    append.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await stream.delta(' tail');
    await vi.advanceTimersByTimeAsync(200);
    const retracted = stream.retract();
    await vi.advanceTimersByTimeAsync(500);
    expect(commits).toEqual(['orphan']);
    release();
    await retracted;
    expect(commits).toEqual(['orphan', ' tail', 'message.retracted']);
    await stream.delta('replay');
    expect(commits.at(-1)).toBe('replay');
  });

  it('reports a failed background commit to the next caller', async () => {
    const { stream, commits, append } = fakeStream();
    await stream.delta('a');
    append.mockRejectedValueOnce(new Error('store failed'));
    await stream.delta('b');
    await vi.advanceTimersByTimeAsync(200);
    await expect(stream.delta('c')).rejects.toThrow('store failed');
    await expect(stream.retract()).rejects.toThrow('store failed');
    await expect(stream.takeMessageId()).rejects.toThrow('store failed');
    expect(commits).toEqual(['a']);
  });

  it('notifies onFirstDelta once per message and re-arms after takeMessageId or retract', async () => {
    const onFirstDelta = vi.fn();
    const { stream, append } = fakeStream(onFirstDelta);

    await stream.delta('first');
    expect(onFirstDelta).toHaveBeenCalledTimes(1);

    await stream.delta(' second');
    await vi.advanceTimersByTimeAsync(200);
    expect(onFirstDelta).toHaveBeenCalledTimes(1);

    // Oversized first delta on the next message splits across two chunks but notifies once.
    await stream.takeMessageId();
    await stream.delta('x'.repeat(4000));
    expect(onFirstDelta).toHaveBeenCalledTimes(2);

    // Retraction re-arms the notification for the replayed attempt.
    await stream.retract();
    await stream.delta('replay');
    expect(onFirstDelta).toHaveBeenCalledTimes(3);

    // A failed first commit must not invoke onFirstDelta.
    await stream.takeMessageId();
    append.mockRejectedValueOnce(new Error('store failed'));
    await expect(stream.delta('boom')).rejects.toThrow('store failed');
    expect(onFirstDelta).toHaveBeenCalledTimes(3);
  });
});

describe('HostedTextDeltaStream ephemeral buffer mode', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-ephemeral-deltas-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('buffers deltas in memory with zero message.delta journal commits and applies backpressure', async () => {
    const session = await openSession(root);
    try {
      const onFirstDelta = vi.fn();
      const buffer = new HostedPromptDeltaBuffer();
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        onFirstDelta,
        buffer,
      );

      await stream.delta('Hello ');
      await stream.delta('ephemeral');
      const messageId = await stream.takeMessageId();
      expect(messageId).toBeDefined();
      expect(onFirstDelta).toHaveBeenCalledTimes(1);
      expect(buffer.hasStreamedMessage(messageId!)).toBe(true);

      const journalDeltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(journalDeltas).toHaveLength(0);

      const items = buffer.unacknowledged(0, 0);
      expect(items.map((item) => item.text)).toEqual(['Hello ', 'ephemeral']);
      expect(items.map((item) => item.deltaSeq)).toEqual([1, 2]);
      expect(
        items.every(
          (item) =>
            item.messageId === messageId &&
            item.anchorSequence === session.authority.committedSequence,
        ),
      ).toBe(true);
      buffer.ack(2, session.authority.committedSequence);

      // Fill to 64 KiB cap to trigger async backpressure until ack() frees space.
      const largeChunk = 'x'.repeat(EPHEMERAL_DELTA_BUFFER_MAX_BYTES);
      await stream.delta(largeChunk);
      await stream.flush();
      expect(buffer.bufferedBytes).toBe(EPHEMERAL_DELTA_BUFFER_MAX_BYTES);

      let unblocked = false;
      const blockedAppend = (async () => {
        await stream.delta('tail-after-cap');
        await stream.flush();
        unblocked = true;
      })();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unblocked).toBe(false);
      expect(buffer.bufferedBytes).toBe(EPHEMERAL_DELTA_BUFFER_MAX_BYTES);

      const lastFilledSeq = buffer.unacknowledged(2, 0).at(-1)!.deltaSeq;
      buffer.ack(lastFilledSeq, session.authority.committedSequence);
      await blockedAppend;
      expect(unblocked).toBe(true);
      expect(
        buffer.unacknowledged(lastFilledSeq, 0).map((i) => i.text),
      ).toEqual(['tail-after-cap']);
    } finally {
      await session.close();
    }
  });

  it('re-anchors a parked delta when committedSequence and ack advance during backpressure', async () => {
    const session = await openSession(root);
    try {
      const buffer = new HostedPromptDeltaBuffer(5);
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        undefined,
        buffer,
      );
      const beforeSeq = session.authority.committedSequence;

      await stream.delta('aaaa');
      await stream.flush();
      expect(buffer.bufferedBytes).toBe(4);

      let unblocked = false;
      const parked = (async () => {
        await stream.delta('bb');
        await stream.flush();
        unblocked = true;
      })();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unblocked).toBe(false);

      // A durable journal event commits while append() is parked at the cap.
      await session.sink.write({
        uuid: 'umsg_steer_1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        cwd: root,
        version: 'test',
        type: 'user',
        subtype: 'mid_turn_user_message',
        daemonPromptId: 'turn-1',
        message: { role: 'user', parts: [{ text: 'steer' }] },
      });
      const advancedSeq = session.authority.committedSequence;
      expect(advancedSeq).toBeGreaterThan(beforeSeq);

      // Ingest delivers delta 1 + the new durable event and acks past beforeSeq.
      buffer.ack(1, advancedSeq);
      await parked;
      expect(unblocked).toBe(true);

      // Delta 2 must be anchored at advancedSeq so it stays eligible and is not pruned unsent.
      const remaining = buffer.unacknowledged(1, advancedSeq);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toMatchObject({
        deltaSeq: 2,
        anchorSequence: advancedSeq,
        text: 'bb',
      });
      buffer.ack(1, advancedSeq);
      expect(buffer.unacknowledged(1, advancedSeq)).toHaveLength(1);
      buffer.ack(2, advancedSeq);
      expect(buffer.bufferedBytes).toBe(0);

      // Direct static-anchor callers are also clamped to ackedJournalCursor.
      const direct = new HostedPromptDeltaBuffer(5);
      expect(await direct.append(5, 'm1', 'aaaa')).toBe(1);
      const directParked = direct.append(5, 'm1', 'bb');
      await new Promise((resolve) => setTimeout(resolve, 15));
      direct.ack(1, 6);
      expect(await directParked).toBe(2);
      expect(direct.unacknowledged(1, 6)).toMatchObject([
        { deltaSeq: 2, anchorSequence: 6, text: 'bb' },
      ]);
    } finally {
      await session.close();
    }
  });

  it('wakes parked append on close() and falls back to journal after backpressure timeout or abandon()', async () => {
    const session = await openSession(root);
    try {
      // close() immediately unblocks a waiter parked at the 64 KiB cap.
      const closingBuffer = new HostedPromptDeltaBuffer(4);
      expect(await closingBuffer.append(1, 'm-close', 'aaaa')).toBe(1);
      let closeResolved = false;
      const parkedOnClose = closingBuffer
        .append(1, 'm-close', 'bb')
        .then((seq) => {
          closeResolved = true;
          return seq;
        });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closeResolved).toBe(false);
      closingBuffer.close();
      expect(await parkedOnClose).toBe(0);
      expect(closeResolved).toBe(true);

      // Bounded backpressure timeout abandons the buffer, clears streamedMessages so the
      // interrupted message reconciles on message.committed, and routes subsequent messages
      // to durable journal message.delta commits.
      const buffer = new HostedPromptDeltaBuffer(8, 30);
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        undefined,
        buffer,
      );
      await stream.delta('12345678');
      await stream.flush();
      const firstId = buffer.unacknowledged(0, 0)[0]!.messageId;
      expect(buffer.hasStreamedMessage(firstId)).toBe(true);

      // Over-cap append times out instead of hanging forever.
      await stream.delta('tail-unacked');
      await stream.flush();
      expect(buffer.isAbandoned).toBe(true);
      expect(buffer.bufferedBytes).toBe(0);
      expect(buffer.hasStreamedMessage(firstId)).toBe(false);

      // Interrupted message does not write partial journal deltas (reconcileAssistantText repairs it).
      await stream.delta('more-of-interrupted');
      expect(await stream.takeMessageId()).toBe(firstId);
      const deltasAfterFirst = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(deltasAfterFirst).toHaveLength(0);

      // New messages after abandon() fall back cleanly to durable journal message.delta events.
      await stream.delta('fallback-round-2 ');
      await stream.delta('chunk-2');
      const secondId = await stream.takeMessageId();
      const journalDeltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(journalDeltas).toHaveLength(2);
      expect(journalDeltas.map((event) => event.payload['text'])).toEqual([
        'fallback-round-2 ',
        'chunk-2',
      ]);
      expect(
        journalDeltas.every((event) => event.payload['messageId'] === secondId),
      ).toBe(true);

      // If a brand-new message parks on its very first chunk behind an earlier message's
      // unacked bytes and times out, that first chunk falls through directly to the journal.
      const firstChunkBuffer = new HostedPromptDeltaBuffer(4, 30);
      expect(await firstChunkBuffer.append(1, 'm-prev', '1234')).toBe(1);
      const freshStream = new HostedTextDeltaStream(
        session,
        'turn-2',
        undefined,
        firstChunkBuffer,
      );
      await freshStream.delta('fresh-first-chunk');
      const freshId = await freshStream.takeMessageId();
      expect(firstChunkBuffer.isAbandoned).toBe(true);
      const freshDeltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter(
          (event) =>
            event.kind === 'message.delta' &&
            event.payload['messageId'] === freshId,
        );
      expect(freshDeltas.map((event) => event.payload['text'])).toEqual([
        'fresh-first-chunk',
      ]);
    } finally {
      await session.close();
    }
  });

  it('drops unsent buffered chunks on retract() and journals message.retracted for both in-process and cross-process takeover', async () => {
    const session = await openSession(root);
    try {
      const buffer = new HostedPromptDeltaBuffer();
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        undefined,
        buffer,
      );

      await stream.delta('sent-prefix ');
      await stream.delta('unsent-tail');
      await stream.flush();
      const initialItems = buffer.unacknowledged(0, 0);
      expect(initialItems).toHaveLength(2);
      const originalMsgId = initialItems[0]!.messageId;

      // Mark only the first delta as sent over HTTP; the second stays unsent.
      buffer.markSentThrough(1);
      await stream.retract();

      // Unsent delta 2 was dropped before leaving the process; sent delta 1 remains until acked.
      expect(buffer.unacknowledged(0, 0).map((item) => item.deltaSeq)).toEqual([
        1,
      ]);

      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(1);
      expect(retractions[0]!.payload['messageId']).toBe(originalMsgId);
      expect(
        retractions[0]!.payload['fromSequence'] as number,
      ).toBeGreaterThanOrEqual(1);

      // Cross-process takeover retraction succeeds even with zero journaled message.delta events.
      const crashedMsgId = '99999999-9999-4999-8999-999999999999';
      const routeRef = await session.resources.publish(
        'managed-model-route',
        Buffer.from('{}'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'modelAttemptStartTest',
          commandId: 'model-attempt-start-ephemeral-test',
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `evt-${sequence}`,
          occurredAt: Date.now(),
          sessionKey: session.authority.sessionHeader.sessionKey,
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          kind: 'model.attempt',
          payload: {
            attemptId: 'turn-1:main:0',
            routeRef,
            inputCheckpointRef: null,
            state: 'started',
            usageRef: null,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      await stream.retractOriginal(
        crashedMsgId,
        {
          sourceBootId: 'boot-0',
          sourceEventEpoch: 'epoch-0',
          sourceActivation: session.activation,
        },
        true,
      );
      const allRetractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(allRetractions).toHaveLength(2);
      expect(allRetractions[1]!.payload['messageId']).toBe(crashedMsgId);
      expect(allRetractions[1]!.payload['throughSequence']).toBeDefined();
    } finally {
      await session.close();
    }
  });

  it('streams ephemeral thought and text chunks separately, wakes on each first chunk, and retracts thought-only messages', async () => {
    const session = await openSession(root);
    try {
      const onFirstDelta = vi.fn();
      const buffer = new HostedPromptDeltaBuffer();
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        onFirstDelta,
        buffer,
      );

      await stream.thought('Plan: ');
      expect(onFirstDelta).toHaveBeenCalledTimes(1);

      // Buffered continuation thought chunk does not merge into the subsequent text chunk.
      await stream.thought('step 2');
      await stream.delta('Answer!');
      expect(onFirstDelta).toHaveBeenCalledTimes(2);
      const messageId = await stream.takeMessageId();
      expect(messageId).toBeDefined();
      expect(buffer.hasStreamedMessage(messageId!)).toBe(true);

      const items = buffer.unacknowledged(0, 0);
      expect(
        items.map((item) => ({
          kind: item.kind,
          text: item.text,
          messageId: item.messageId,
        })),
      ).toEqual([
        { kind: 'thought', text: 'Plan: ', messageId },
        { kind: 'thought', text: 'step 2', messageId },
        { kind: 'text', text: 'Answer!', messageId },
      ]);

      // A thought-only message does not mark visible text as streamed, and retracts cleanly.
      await stream.thought('orphaned reasoning');
      expect(onFirstDelta).toHaveBeenCalledTimes(3);
      const pending = buffer.unacknowledged(items.at(-1)!.deltaSeq, 0);
      expect(pending).toHaveLength(1);
      const orphanId = pending[0]!.messageId;
      expect(orphanId).not.toBe(messageId);
      expect(buffer.hasStreamedMessage(orphanId)).toBe(false);

      await stream.retract();
      expect(buffer.unacknowledged(items.at(-1)!.deltaSeq, 0)).toEqual([]);
      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(1);
      expect(retractions[0]!.payload['messageId']).toBe(orphanId);

      // Zero durable message.delta records were committed.
      expect(
        session.authority
          .eventsInSequenceRange(1, session.authority.committedSequence)
          .filter((event) => event.kind === 'message.delta'),
      ).toHaveLength(0);
    } finally {
      await session.close();
    }
  });

  it('skips thought chunks without writing durable message.delta when ephemeral buffering is disabled', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.thought('private reasoning');
      expect(await stream.takeMessageId()).toBeUndefined();
      expect(
        session.authority
          .eventsInSequenceRange(1, session.authority.committedSequence)
          .filter((event) => event.kind === 'message.delta'),
      ).toHaveLength(0);
    } finally {
      await session.close();
    }
  });

  it('invokes a shared wake callback only once on the first delta', async () => {
    const session = await openSession(root);
    try {
      const wake = vi.fn();
      const buffer = new HostedPromptDeltaBuffer();
      const stream = new HostedTextDeltaStream(
        session,
        'turn-1',
        wake,
        buffer,
        wake,
      );
      await stream.delta('hello ');
      expect(wake).toHaveBeenCalledTimes(1);
      await stream.delta('world');
      await stream.flush();
      expect(wake).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
    }
  });
});
