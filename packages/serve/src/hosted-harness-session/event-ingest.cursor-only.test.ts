/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedSessionStoreHttpError,
  type ManagedEventIngestReceipt,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ensureHostedPromptDeltaBuffer } from '../hosted-ephemeral-deltas.js';
import { startHostedEventIngest } from './event-ingest.js';
import type { HostedSession } from './session-state.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';

interface FakeJournalEvent {
  readonly v: 1;
  readonly sequence: number;
  readonly eventId: string;
  readonly kind: string;
  readonly occurredAt: number;
  readonly payload: Record<string, unknown>;
}

function journalEvent(
  sequence: number,
  kind: string,
  payload: Record<string, unknown> = {},
): FakeJournalEvent {
  return {
    v: 1,
    sequence,
    eventId: `evt-${sequence}`,
    kind,
    occurredAt: sequence,
    payload,
  };
}

function cursorOnlyFixture(options?: {
  ephemeralTextDeltas?: boolean;
  replies?: Array<
    (req: ManagedEventIngestRequest) => Promise<ManagedEventIngestReceipt>
  >;
}) {
  const events: FakeJournalEvent[] = [];
  const resources = new Map<string, Buffer>();
  const requests: ManagedEventIngestRequest[] = [];
  const replies = [...(options?.replies ?? [])];
  let ephemeralEnabled = options?.ephemeralTextDeltas ?? true;

  const storeBody = (
    resourceId: string,
    record: unknown,
  ): ManagedSessionDurableRef => {
    const bytes = Buffer.from(JSON.stringify(record), 'utf8');
    resources.set(resourceId, bytes);
    return {
      resourceId,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  };

  const readResource = vi.fn(async (ref: ManagedSessionDurableRef) => {
    const bytes = resources.get(ref.resourceId);
    if (!bytes) throw new Error(`missing resource ${ref.resourceId}`);
    return bytes;
  });

  const ingestEvents = vi.fn(async (req: ManagedEventIngestRequest) => {
    requests.push(req);
    const next = replies.shift();
    if (next) return next(req);
    const highestDelta = (req.events as Array<{ deltaSeq?: number }>).reduce(
      (max, event) =>
        typeof event.deltaSeq === 'number' && event.deltaSeq > max
          ? event.deltaSeq
          : max,
      0,
    );
    const terminal = (req.events as Array<{ type?: string }>).some(
      (event) => event.type === 'turn_complete' || event.type === 'turn_error',
    );
    return {
      cursor: req.throughSequence,
      ...(highestDelta > 0 ? { deltaCursor: highestDelta } : {}),
      leaseRenewAfterMillis: 20_000,
      terminal,
    };
  });

  const session = {
    streams: new Set<() => void>(),
    ephemeralDeltas: new Map(),
    blocked: false,
    active: { promptId: PROMPT_ID },
    stores: {
      ingestEvents,
      supportsEphemeralTextDeltas: () => ephemeralEnabled,
    },
    managed: {
      resources: {
        read: readResource,
      },
      authority: {
        get committedSequence() {
          return events.at(-1)?.sequence ?? 0;
        },
        sessionHeader: { sessionKey: { sessionId: SESSION_ID } },
        readCommittedEvents: async ({
          afterSequence,
          limit,
        }: {
          afterSequence: number;
          limit: number;
        }) =>
          events
            .filter((event) => event.sequence > afterSequence)
            .slice(0, limit),
        eventsInSequenceRange: (from: number, to: number) =>
          events.filter(
            (event) => event.sequence >= from && event.sequence <= to,
          ),
        hasMessageDeltaBefore: (messageId: string, sequence: number) =>
          events.some(
            (event) =>
              event.sequence < sequence &&
              event.kind === 'message.delta' &&
              event.payload['messageId'] === messageId,
          ),
      },
    },
  } as unknown as HostedSession;

  const pushMessage = (
    sequence: number,
    role: 'user' | 'assistant' | 'tool_result',
    record: Partial<ChatRecord> & { uuid: string },
  ) => {
    const ref = storeBody(`res-${sequence}`, {
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-12-16T00:00:00.000Z',
      cwd: '/tmp',
      version: 'test',
      type: role,
      daemonPromptId: PROMPT_ID,
      ...record,
    });
    events.push(
      journalEvent(sequence, 'message.committed', {
        role,
        messageId: record.uuid,
        contentRef: ref,
      }),
    );
    return ref;
  };

  const start = (afterSequence = 0, intervalMs?: number) =>
    startHostedEventIngest({
      session,
      sessionId: SESSION_ID,
      epoch: 'epoch_1',
      promptId: PROMPT_ID,
      turnId: 'turn_1',
      afterSequence,
      ...(intervalMs === undefined ? {} : { intervalMs }),
    });

  return {
    session,
    events,
    requests,
    ingestEvents,
    readResource,
    storeBody,
    pushMessage,
    setEphemeralTextDeltas: (value: boolean) => {
      ephemeralEnabled = value;
    },
    start,
  };
}

describe('startHostedEventIngest cursor-only deferral', () => {
  it('defers cursor-only envelopes across 250ms ticks and wake() until the heartbeat is due', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const sentAt: number[] = [];
      const fix = cursorOnlyFixture({
        replies: [
          async (req) => {
            sentAt.push(Date.now() - origin);
            return {
              cursor: req.throughSequence,
              leaseRenewAfterMillis: 15_000,
              terminal: false,
            };
          },
          async (req) => {
            sentAt.push(Date.now() - origin);
            return {
              cursor: req.throughSequence,
              leaseRenewAfterMillis: 15_000,
              terminal: true,
            };
          },
        ],
      });
      const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
      // Mark MESSAGE_ID as streamed in memory so assistant message.committed is cursor-only.
      await buffer.append(0, MESSAGE_ID, 'already-sent');
      buffer.ack(1, 0);

      fix.events.push(journalEvent(1, 'input.accepted'));
      fix.pushMessage(2, 'user', {
        uuid: 'umsg_initial:1',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      });
      fix.events.push(journalEvent(3, 'model.attempt', { state: 'started' }));
      fix.pushMessage(4, 'assistant', {
        uuid: MESSAGE_ID,
        message: { role: 'model', parts: [{ text: 'already-sent' }] },
      });

      const handle = fix.start(1);
      await vi.advanceTimersByTimeAsync(1_000);
      handle.wake();
      await vi.advanceTimersByTimeAsync(18_750);
      expect(fix.requests).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(250);
      expect(fix.requests).toHaveLength(1);
      expect(fix.requests[0]).toMatchObject({
        afterSequence: 1,
        throughSequence: 4,
      });
      expect(
        (fix.requests[0]!.events as Array<{ id: number; type: string }>).map(
          (event) => [event.id, event.type],
        ),
      ).toEqual([
        [2, 'managed_journal_event'],
        [3, 'managed_journal_event'],
        [4, 'managed_journal_event'],
      ]);

      // Subsequent cursor-only progress respects the refreshed 15s leaseRenewAfterMillis.
      fix.events.push(journalEvent(5, 'checkpoint.committed'));
      await vi.advanceTimersByTimeAsync(14_750);
      expect(fix.requests).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(sentAt).toEqual([20_000, 35_000]);
      expect(fix.requests[1]).toMatchObject({
        afterSequence: 4,
        throughSequence: 5,
      });
      expect(fix.session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<{
    name: string;
    trigger: 'poll' | 'wake';
    addPublic: (
      fix: ReturnType<typeof cursorOnlyFixture>,
    ) => Promise<void> | void;
    expectedType: string;
  }>([
    {
      name: 'ephemeral text delta',
      trigger: 'wake',
      addPublic: async (fix) => {
        const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
        await buffer.append(2, MESSAGE_ID, 'hello', 'text');
      },
      expectedType: 'session_update',
    },
    {
      name: 'ephemeral thought delta',
      trigger: 'wake',
      addPublic: async (fix) => {
        const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
        await buffer.append(2, MESSAGE_ID, 'reasoning', 'thought');
      },
      expectedType: 'session_update',
    },
    {
      name: 'session_update (message.delta)',
      trigger: 'poll',
      addPublic: (fix) => {
        fix.events.push(
          journalEvent(3, 'message.delta', {
            turnId: PROMPT_ID,
            messageId: MESSAGE_ID,
            text: 'chunk',
          }),
        );
      },
      expectedType: 'session_update',
    },
    {
      name: 'managed_journal_event with data.update (tool_result progress)',
      trigger: 'poll',
      addPublic: (fix) => {
        fix.pushMessage(3, 'tool_result', {
          uuid: 'tool-res-1',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-1',
                  name: 'read_file',
                  response: { executionStatus: 'success', output: 'ok' },
                },
              },
            ],
          },
        });
      },
      expectedType: 'managed_journal_event',
    },
    {
      name: 'managed_journal_event with _meta.reconcileAssistantText',
      trigger: 'poll',
      addPublic: (fix) => {
        fix.pushMessage(3, 'assistant', {
          uuid: 'unstreamed-msg',
          message: { role: 'model', parts: [{ text: 'unstreamed answer' }] },
        });
      },
      expectedType: 'managed_journal_event',
    },
    {
      name: 'message_retracted',
      trigger: 'poll',
      addPublic: (fix) => {
        fix.events.push(
          journalEvent(3, 'message.retracted', {
            turnId: PROMPT_ID,
            messageId: MESSAGE_ID,
            fromSequence: 1,
          }),
        );
      },
      expectedType: 'message_retracted',
    },
    {
      name: 'user_message_consumed (mid-turn user message)',
      trigger: 'poll',
      addPublic: (fix) => {
        fix.pushMessage(3, 'user', {
          uuid: 'umsg_mid:1',
          subtype: 'mid_turn_user_message',
          message: { role: 'user', parts: [{ text: 'follow-up' }] },
        });
      },
      expectedType: 'user_message_consumed',
    },
    {
      name: 'turn_complete',
      trigger: 'wake',
      addPublic: (fix) => {
        fix.events.push(
          journalEvent(3, 'turn.settled', {
            turnId: PROMPT_ID,
            outcome: 'completed',
            stopReason: 'end_turn',
          }),
        );
      },
      expectedType: 'turn_complete',
    },
    {
      name: 'turn_error',
      trigger: 'wake',
      addPublic: (fix) => {
        fix.events.push(
          journalEvent(3, 'turn.settled', {
            turnId: PROMPT_ID,
            outcome: 'error',
            stopReason: 'model_unavailable',
          }),
        );
      },
      expectedType: 'turn_error',
    },
  ])(
    'sends $name on its existing trigger together with the deferred cursor-only prefix',
    async ({ trigger, addPublic, expectedType }) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const fix = cursorOnlyFixture();
        fix.events.push(
          journalEvent(1, 'input.accepted'),
          journalEvent(2, 'model.attempt', { state: 'started' }),
        );
        const handle = fix.start(1);

        await vi.advanceTimersByTimeAsync(500);
        expect(fix.requests).toHaveLength(0);

        await addPublic(fix);
        if (trigger === 'wake') {
          handle.wake();
          await vi.advanceTimersByTimeAsync(0);
        } else {
          await vi.advanceTimersByTimeAsync(250);
        }

        expect(fix.requests).toHaveLength(1);
        const sent = fix.requests[0]!.events as Array<{
          id: number;
          type: string;
        }>;
        expect(sent).toHaveLength(2);
        expect(sent[0]).toMatchObject({ id: 2, type: 'managed_journal_event' });
        expect(sent[1]?.type).toBe(expectedType);
        handle.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('sends exactly 64 pending cursor-only envelopes at once without waiting for the heartbeat', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture();
      for (let seq = 1; seq <= 64; seq++) {
        fix.events.push(journalEvent(seq, 'model.attempt', { seq }));
      }
      const handle = fix.start(0);
      await vi.advanceTimersByTimeAsync(0);

      expect(fix.requests).toHaveLength(1);
      expect(fix.requests[0]).toMatchObject({
        afterSequence: 0,
        throughSequence: 64,
      });
      expect(fix.requests[0]!.events).toHaveLength(64);
      handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains a waiting woken public event at 0ms right after a full 64-envelope cursor-only batch', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const sentAt: number[] = [];
      const fix = cursorOnlyFixture({
        replies: [
          async (req) => {
            sentAt.push(Date.now() - origin);
            return {
              cursor: req.throughSequence,
              leaseRenewAfterMillis: 20_000,
              terminal: false,
            };
          },
          async (req) => {
            sentAt.push(Date.now() - origin);
            return {
              cursor: req.throughSequence,
              leaseRenewAfterMillis: 20_000,
              terminal: true,
            };
          },
        ],
      });
      for (let seq = 1; seq <= 63; seq++) {
        fix.events.push(journalEvent(seq, 'model.attempt', { seq }));
      }
      const handle = fix.start(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(fix.requests).toHaveLength(0);

      // Final output commit (seq 64, cursor-only) + turn settlement (seq 65, public + wake).
      fix.events.push(
        journalEvent(64, 'model.attempt', { state: 'output_committed' }),
        journalEvent(65, 'turn.settled', {
          turnId: PROMPT_ID,
          outcome: 'completed',
          stopReason: 'end_turn',
        }),
      );
      handle.wake();
      await vi.advanceTimersByTimeAsync(0);

      expect(fix.requests).toHaveLength(2);
      expect(sentAt).toEqual([250, 250]);
      expect(fix.requests[0]).toMatchObject({
        afterSequence: 0,
        throughSequence: 64,
      });
      expect(fix.requests[0]!.events).toHaveLength(64);
      expect(fix.requests[1]).toMatchObject({
        afterSequence: 64,
        throughSequence: 65,
      });
      expect((fix.requests[1]!.events[0] as { type: string }).type).toBe(
        'turn_complete',
      );
      expect(fix.session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends deferred cursor-only envelopes with recovery_blocked and drains them on flush() and park()', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const blockedFix = cursorOnlyFixture();
      blockedFix.events.push(
        journalEvent(1, 'input.accepted'),
        journalEvent(2, 'model.attempt', { state: 'started' }),
      );
      blockedFix.session.active = undefined;
      blockedFix.session.blocked = true;

      blockedFix.start(1);
      await vi.advanceTimersByTimeAsync(0);

      expect(blockedFix.requests).toHaveLength(1);
      expect(blockedFix.requests[0]).toMatchObject({
        afterSequence: 1,
        throughSequence: 2,
        end: 'recovery_blocked',
      });
      expect(blockedFix.requests[0]!.events).toHaveLength(1);
      expect(blockedFix.session.streams.size).toBe(0);

      const parkFix = cursorOnlyFixture();
      parkFix.events.push(
        journalEvent(1, 'input.accepted'),
        journalEvent(2, 'model.attempt', { state: 'started' }),
      );
      const handle = parkFix.start(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(parkFix.requests).toHaveLength(0);

      await handle.pause();
      await handle.flush();
      expect(parkFix.requests).toHaveLength(1);
      expect(parkFix.requests[0]).toMatchObject({
        afterSequence: 1,
        throughSequence: 2,
      });
      expect(parkFix.requests[0]!.end).toBeUndefined();

      parkFix.events.push(journalEvent(3, 'checkpoint.committed'));
      await handle.park();
      expect(parkFix.requests).toHaveLength(2);
      expect(parkFix.requests[1]).toMatchObject({
        afterSequence: 2,
        throughSequence: 3,
        end: 'parked',
      });
      expect(parkFix.session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a deferred assistant message body only once across ticks and reuses it on wake()', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture();
      const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
      await buffer.append(0, MESSAGE_ID, 'streamed reply');
      buffer.ack(1, 0);

      fix.events.push(journalEvent(1, 'input.accepted'));
      fix.pushMessage(2, 'assistant', {
        uuid: MESSAGE_ID,
        message: { role: 'model', parts: [{ text: 'streamed reply' }] },
      });

      const handle = fix.start(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fix.requests).toHaveLength(0);
      expect(fix.readResource).toHaveBeenCalledTimes(1);

      fix.events.push(
        journalEvent(3, 'turn.settled', {
          turnId: PROMPT_ID,
          outcome: 'completed',
          stopReason: 'end_turn',
        }),
      );
      handle.wake();
      await vi.advanceTimersByTimeAsync(0);

      expect(fix.requests).toHaveLength(1);
      expect(fix.readResource).toHaveBeenCalledTimes(1);
      expect(
        (fix.requests[0]!.events as Array<{ id: number; type: string }>).map(
          (event) => [event.id, event.type],
        ),
      ).toEqual([
        [2, 'managed_journal_event'],
        [3, 'turn_complete'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the envelope cache when ephemeral buffer abandon() runs during backoff', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture({
        replies: [
          async () => {
            throw new ManagedSessionStoreHttpError(
              503,
              'service_unavailable',
              'busy',
            );
          },
        ],
      });
      const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
      fix.events.push(journalEvent(1, 'input.accepted'));
      await buffer.append(1, MESSAGE_ID, 'lost ephemeral prefix');
      fix.pushMessage(2, 'assistant', {
        uuid: MESSAGE_ID,
        message: { role: 'model', parts: [{ text: 'lost ephemeral prefix' }] },
      });

      const handle = fix.start(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(fix.requests).toHaveLength(1);
      // First attempt cached seq 2 without _meta while streamedInMemory was true.
      expect(
        (fix.requests[0]!.events[1] as { _meta?: unknown })._meta,
      ).toBeUndefined();
      expect(fix.readResource).toHaveBeenCalledTimes(1);

      // Backpressure timeout abandons the delta buffer, dropping unacked deltas
      // and clearing streamedMessages.
      buffer.abandon();

      // Next backoff retry must invalidate the cache, rebuild seq 2 with
      // _meta.reconcileAssistantText, and send it as public.
      await vi.advanceTimersByTimeAsync(250);
      expect(fix.requests).toHaveLength(2);
      expect(fix.readResource).toHaveBeenCalledTimes(2);
      expect(fix.requests[1]!.events).toHaveLength(1);
      expect(fix.requests[1]!.events[0]).toMatchObject({
        id: 2,
        type: 'managed_journal_event',
        _meta: {
          reconcileAssistantText: {
            messageId: MESSAGE_ID,
            text: 'lost ephemeral prefix',
          },
        },
      });
      handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the envelope cache when supportsEphemeralTextDeltas() flips during backoff', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture({
        ephemeralTextDeltas: true,
        replies: [
          async () => {
            throw new ManagedSessionStoreHttpError(
              503,
              'service_unavailable',
              'rolling downgrade',
            );
          },
        ],
      });
      fix.events.push(journalEvent(1, 'input.accepted'));
      fix.pushMessage(2, 'assistant', {
        uuid: 'unstreamed-msg',
        message: { role: 'model', parts: [{ text: 'final text' }] },
      });

      const handle = fix.start(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(fix.requests).toHaveLength(1);
      expect(fix.requests[0]!.events[0]).toMatchObject({
        id: 2,
        type: 'managed_journal_event',
        _meta: {
          reconcileAssistantText: {
            messageId: 'unstreamed-msg',
            text: 'final text',
          },
        },
      });

      fix.setEphemeralTextDeltas(false);
      await vi.advanceTimersByTimeAsync(250);

      expect(fix.requests).toHaveLength(2);
      expect(fix.readResource).toHaveBeenCalledTimes(2);
      expect(fix.requests[1]!.events[0]).toMatchObject({
        id: 2,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'final text' },
          },
        },
      });
      handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the envelope cache on cursor_mismatch and rebuilds from the reported cursor', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture({
        replies: [
          async () => {
            throw new ManagedSessionStoreHttpError(
              409,
              'managed_event_ingest_cursor_mismatch',
              'rewind',
              undefined,
              { cursor: 1 },
            );
          },
        ],
      });
      const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
      await buffer.append(0, MESSAGE_ID, 'done');
      buffer.ack(1, 0);

      fix.events.push(
        journalEvent(1, 'input.accepted'),
        journalEvent(2, 'message.delta', {
          turnId: PROMPT_ID,
          messageId: 'delta-msg',
          text: 'replayed',
        }),
      );
      fix.pushMessage(3, 'assistant', {
        uuid: MESSAGE_ID,
        message: { role: 'model', parts: [{ text: 'done' }] },
      });
      fix.events.push(
        journalEvent(4, 'turn.settled', {
          turnId: PROMPT_ID,
          outcome: 'completed',
          stopReason: 'end_turn',
        }),
      );

      fix.start(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(fix.requests).toHaveLength(1);
      expect(fix.readResource).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(fix.requests).toHaveLength(2);
      // cursor_mismatch cleared the cache, so seq 3 was rebuilt once on replay.
      expect(fix.readResource).toHaveBeenCalledTimes(2);
      expect(
        (fix.requests[1]!.events as Array<{ id: number; type: string }>).map(
          (event) => [event.id, event.type],
        ),
      ).toEqual([
        [2, 'session_update'],
        [3, 'managed_journal_event'],
        [4, 'turn_complete'],
      ]);
      expect(fix.session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces a wake() arriving during a slow cursor-only body read into one push without an extra read', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const fix = cursorOnlyFixture();
      const buffer = ensureHostedPromptDeltaBuffer(fix.session, PROMPT_ID);
      await buffer.append(0, MESSAGE_ID, 'streamed');
      buffer.ack(1, 0);

      fix.events.push(journalEvent(1, 'input.accepted'));
      const ref = fix.pushMessage(2, 'assistant', {
        uuid: MESSAGE_ID,
        message: { role: 'model', parts: [{ text: 'streamed' }] },
      });
      let releaseRead!: () => void;
      const originalRead = fix.readResource.getMockImplementation()!;
      fix.readResource.mockImplementationOnce(async (r) => {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        return originalRead(r);
      });

      const handle = fix.start(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(fix.readResource).toHaveBeenCalledTimes(1);
      expect(fix.readResource).toHaveBeenCalledWith(ref);
      expect(fix.requests).toHaveLength(0);

      // Settlement commits and wakes while the cursor-only body read is in flight.
      fix.events.push(
        journalEvent(3, 'turn.settled', {
          turnId: PROMPT_ID,
          outcome: 'completed',
          stopReason: 'end_turn',
        }),
      );
      handle.wake();

      releaseRead();
      await vi.advanceTimersByTimeAsync(0);

      expect(fix.requests).toHaveLength(1);
      expect(fix.readResource).toHaveBeenCalledTimes(1);
      expect(
        (fix.requests[0]!.events as Array<{ id: number; type: string }>).map(
          (event) => [event.id, event.type],
        ),
      ).toEqual([
        [2, 'managed_journal_event'],
        [3, 'turn_complete'],
      ]);
      expect(fix.session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
