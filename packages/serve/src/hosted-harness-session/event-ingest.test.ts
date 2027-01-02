/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  type ManagedEventIngestReceipt,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  registerHostedEventPushRoute,
  startHostedEventIngest,
} from './event-ingest.js';
import type { HostedSession } from './session-state.js';

const PROMPT = '11111111-1111-4111-8111-111111111111';

function delta(sequence: number) {
  return {
    v: 1 as const,
    sequence,
    eventId: `event-${sequence}`,
    kind: 'message.delta',
    occurredAt: sequence,
    payload: { text: `t${sequence}`, turnId: PROMPT, messageId: 'message-1' },
  };
}

function fixture(
  count: number,
  replies: Array<
    (request: ManagedEventIngestRequest) => Promise<ManagedEventIngestReceipt>
  >,
) {
  const events = Array.from({ length: count }, (_, index) => delta(index + 1));
  const requests: ManagedEventIngestRequest[] = [];
  const ingestEvents = vi.fn(async (request: ManagedEventIngestRequest) => {
    requests.push(request);
    const reply = replies.shift();
    return reply
      ? reply(request)
      : {
          cursor: request.throughSequence,
          leaseRenewAfterMillis: 60_000,
          terminal: false,
        };
  });
  const session = {
    streams: new Set<() => void>(),
    blocked: false,
    active: { promptId: PROMPT },
    stores: { ingestEvents },
    managed: {
      authority: {
        get committedSequence() {
          return events.length;
        },
        sessionHeader: { sessionKey: { sessionId: 'session-1' } },
        settlePendingAppend: async () => undefined,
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
        streamedDeltaMessageIds: (throughSequence: number) =>
          new Set(
            events
              .filter(
                (event) =>
                  event.sequence <= throughSequence &&
                  event.kind === 'message.delta',
              )
              .map((event) => event.payload['messageId'] as string),
          ),
      },
    },
  } as unknown as HostedSession;
  const start = (afterSequence: number) =>
    startHostedEventIngest({
      session,
      sessionId: 'session-1',
      epoch: 'epoch_1',
      promptId: PROMPT,
      turnId: 'turn_1',
      afterSequence,
      intervalMs: 5,
    });
  return { session, events, requests, ingestEvents, start };
}

const settled = async (request: ManagedEventIngestRequest) => ({
  cursor: request.throughSequence,
  leaseRenewAfterMillis: 60_000,
  terminal: true,
});

describe('startHostedEventIngest', () => {
  it('skips an empty push on start and sends as soon as events commit', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const { session, events, requests } = fixture(1, [settled]);

      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(500);
      expect(requests).toHaveLength(0);

      events.push(delta(2));
      await vi.advanceTimersByTimeAsync(250);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        afterSequence: 1,
        throughSequence: 2,
      });
      expect(
        (requests[0]!.events as Array<{ id: number }>).map((event) => event.id),
      ).toEqual([2]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renews the lease after the default 20s interval when no events arrive', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const times: number[] = [];
      const { session, requests } = fixture(1, [
        async (request) => {
          times.push(Date.now() - origin);
          return {
            cursor: request.throughSequence,
            leaseRenewAfterMillis: 15_000,
            terminal: false,
          };
        },
        async (request) => {
          times.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(19_750);
      expect(requests).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(250);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        afterSequence: 1,
        throughSequence: 1,
        events: [],
      });
      expect(requests[0]!.end).toBeUndefined();

      await vi.advanceTimersByTimeAsync(14_750);
      expect(requests).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(times).toEqual([20_000, 35_000]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still sends recovery-blocked immediately on start when no new events exist', async () => {
    const { session, requests, start } = fixture(1, []);
    session.active = undefined;
    session.blocked = true;
    start(1);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      afterSequence: 1,
      throughSequence: 1,
      events: [],
      end: 'recovery_blocked',
    });
  });

  it('pushes the envelopes after the admission cursor and stops once the Turn settles', async () => {
    const { session, requests, start } = fixture(3, [settled]);
    start(1);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      eventEpoch: 'epoch_1',
      turnId: 'turn_1',
      promptId: PROMPT,
      afterSequence: 1,
      throughSequence: 3,
    });
    expect(
      (requests[0]!.events as Array<{ id: number }>).map((event) => event.id),
    ).toEqual([2, 3]);
    expect(session.eventIngests?.size).toBe(0);
  });

  it('resumes from the cursor the control plane reports', async () => {
    const { session, requests, start } = fixture(3, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_cursor_mismatch',
          'behind',
          undefined,
          { cursor: 0 },
        );
      },
      settled,
    ]);
    start(2);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests.map((request) => request.afterSequence)).toEqual([2, 0]);
    expect(
      (requests[1]!.events as Array<{ id: number }>).map((event) => event.id),
    ).toEqual([1, 2, 3]);
  });

  it('retries before the admission is recorded and stops when the Turn is not its own', async () => {
    const refusal = (code: string) => async () => {
      throw new ManagedSessionStoreHttpError(409, code, code);
    };
    const { session, requests, start } = fixture(1, [
      refusal('managed_event_ingest_not_ready'),
      refusal('managed_event_ingest_not_owner'),
    ]);
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests).toHaveLength(2);
  });

  it('ends with the recovery-blocked marker once no prompt is active and the journal is drained', async () => {
    const { session, requests, start } = fixture(2, []);
    session.active = undefined;
    session.blocked = true;
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests.at(-1)).toMatchObject({
      throughSequence: 2,
      end: 'recovery_blocked',
    });
  });

  it('retries a refused recovery-blocked marker on the next tick', async () => {
    const { session, events, requests, start } = fixture(2, [
      async () => {
        events.push(delta(3));
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          'The end marker does not follow the committed journal.',
        );
      },
    ]);
    session.active = undefined;
    session.blocked = true;
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(
      requests.map(({ throughSequence, end }) => [throughSequence, end]),
    ).toEqual([
      [2, 'recovery_blocked'],
      [3, 'recovery_blocked'],
    ]);
  });

  it('delivers the result of a cancelled Turn after its recovery-blocked marker is refused', async () => {
    const { session, events, requests, start } = fixture(2, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          "The Turn's durable state does not support the end marker.",
          false,
          { reason: 'turn_state_unsupported', turnStatus: 'CANCELLING' },
        );
      },
      async ({ throughSequence }) => ({
        cursor: throughSequence,
        leaseRenewAfterMillis: 60_000,
        terminal: false,
      }),
      settled,
    ]);
    session.active = undefined;
    session.blocked = true;
    start(0);

    // The refused request's events are sent again, its marker is not.
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(2);
    expect(session.streams.size).toBe(1);
    events.push(delta(3));

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(
      requests.filter(({ end }) => end !== undefined).map(({ end }) => end),
    ).toEqual(['recovery_blocked']);
    expect(requests.at(-1)).toMatchObject({ throughSequence: 3 });
  });

  it('stops immediately when recovery-blocked end marker is refused for unsupported turn state', async () => {
    const { session, requests, start } = fixture(2, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          "The Turn's durable state does not support the end marker.",
          false,
          { reason: 'turn_state_unsupported', turnStatus: 'FAILED' },
        );
      },
    ]);
    session.active = undefined;
    session.blocked = true;
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      throughSequence: 2,
      end: 'recovery_blocked',
    });
  });

  it('stops after one retry when an older server repeats end_refused at the same sequence', async () => {
    const { session, requests, start } = fixture(2, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          "The Turn's durable state does not support the end marker.",
        );
      },
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          "The Turn's durable state does not support the end marker.",
        );
      },
    ]);
    session.active = undefined;
    session.blocked = true;
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests).toHaveLength(2);
  });

  it('backs off a journal-behind refusal while the sequence does not advance', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const times: number[] = [];
      const journalBehind = () => async () => {
        times.push(Date.now() - origin);
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          'The end marker does not follow the committed journal.',
          false,
          { reason: 'journal_behind', committedSequence: 3 },
        );
      };
      const { session } = fixture(2, [
        journalBehind(),
        journalBehind(),
        journalBehind(),
        journalBehind(),
      ]);
      session.active = undefined;
      session.blocked = true;
      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 0,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(times).toEqual([0, 250, 500, 1000]);
      expect(session.streams.size).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a block after a commit that landed without an answer', async () => {
    const { session, events, requests, start } = fixture(2, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_end_refused',
          'The end marker does not follow the committed journal.',
          false,
          { reason: 'journal_behind', committedSequence: 3 },
        );
      },
    ]);
    session.managed.authority.settlePendingAppend = async () => {
      events.push(delta(3));
    };
    session.active = undefined;
    session.blocked = true;
    start(0);

    await vi.waitFor(() => expect(session.streams.size).toBe(0));
    expect(requests.at(-1)).toMatchObject({
      throughSequence: 3,
      end: 'recovery_blocked',
    });
  });

  it('drains multiple batches before sending the parked marker', async () => {
    const { session, events, requests, start } = fixture(2, []);
    const ingest = start(0);
    await ingest.pause();
    for (let sequence = 3; sequence <= 130; sequence++) {
      events.push(delta(sequence));
    }

    await ingest.flush();
    expect(requests.every((request) => request.end === undefined)).toBe(true);
    await ingest.park();

    expect(
      requests.map(({ afterSequence, throughSequence, events, end }) => [
        afterSequence,
        throughSequence,
        events.length,
        end,
      ]),
    ).toEqual([
      [0, 2, 2, undefined],
      [2, 66, 64, undefined],
      [66, 130, 64, undefined],
      [130, 130, 0, 'parked'],
    ]);
    expect(session.streams.size).toBe(0);
  });

  it('parks with the remaining tail after the seal', async () => {
    const { session, requests, start } = fixture(2, []);
    const ingest = start(0);
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await ingest.park();

    expect(requests.at(-1)).toMatchObject({
      afterSequence: 2,
      throughSequence: 2,
      end: 'parked',
    });
    expect(session.streams.size).toBe(0);
  });

  it('backs off exponentially up to 5s on not_ready, 5xx, contention, and transport errors', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const times: number[] = [];
      const errors = [
        () =>
          new ManagedSessionStoreHttpError(
            409,
            'managed_event_ingest_not_ready',
            'not ready',
          ),
        () =>
          new ManagedSessionStoreHttpError(
            503,
            'service_unavailable',
            'overloaded',
          ),
        () => new ManagedSessionStoreTransportError('network down'),
        () =>
          new ManagedSessionStoreHttpError(
            409,
            'tenant_guard_contended',
            'contended',
            true,
          ),
        () => new ManagedSessionStoreHttpError(500, 'internal_error', 'failed'),
        () =>
          new ManagedSessionStoreHttpError(
            409,
            'managed_event_ingest_not_ready',
            'still not ready',
          ),
        () => new ManagedSessionStoreTransportError('reset by peer'),
      ];
      const { session } = fixture(1, [
        ...errors.map((makeError) => async () => {
          times.push(Date.now() - origin);
          throw makeError();
        }),
        async (request) => {
          times.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 0,
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(times).toEqual([0, 250, 750, 1750, 3750, 7750, 12750, 17750]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets backoff after a successful push or cursor mismatch', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const times: number[] = [];
      const fail503 = async () => {
        times.push(Date.now() - origin);
        throw new ManagedSessionStoreHttpError(
          503,
          'service_unavailable',
          'busy',
        );
      };
      const { session, events } = fixture(2, [
        fail503,
        fail503,
        async () => {
          times.push(Date.now() - origin);
          throw new ManagedSessionStoreHttpError(
            409,
            'managed_event_ingest_cursor_mismatch',
            'behind',
            undefined,
            { cursor: 0 },
          );
        },
        fail503,
        fail503,
        async (request) => {
          times.push(Date.now() - origin);
          events.push(delta(3));
          return {
            cursor: request.throughSequence,
            leaseRenewAfterMillis: 60_000,
            terminal: false,
          };
        },
        async () => {
          times.push(Date.now() - origin);
          throw new ManagedSessionStoreTransportError('transient');
        },
        async (request) => {
          times.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(3_000);
      expect(times).toEqual([0, 250, 750, 1000, 1250, 1750, 2000, 2250]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops retrying not_ready after 60s with bounded backed-off attempts', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const times: number[] = [];
      const { session, ingestEvents } = fixture(1, []);
      ingestEvents.mockImplementation(async () => {
        times.push(Date.now() - origin);
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_event_ingest_not_ready',
          'not ready',
        );
      });

      startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 0,
      });

      await vi.advanceTimersByTimeAsync(80_000);
      expect(session.streams.size).toBe(0);
      expect(times).toHaveLength(17);
      expect(times.slice(0, 6)).toEqual([0, 250, 750, 1750, 3750, 7750]);
      expect(times.at(-1)).toBe(62_750);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes immediately when idle without waiting for the 250ms poll interval', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      const sentAt: number[] = [];
      const { session, events, requests } = fixture(1, [
        async (request) => {
          sentAt.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      const ingest = startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(requests).toHaveLength(0);

      events.push(delta(2));
      ingest.wake();
      await vi.advanceTimersByTimeAsync(0);

      expect(requests).toHaveLength(1);
      expect(sentAt).toEqual([100]);
      expect(
        (requests[0]!.events as Array<{ id: number }>).map((event) => event.id),
      ).toEqual([2]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces wakes while a push is in flight and drains right after success', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      let releaseFirst!: () => void;
      const sentAt: number[] = [];
      const { session, events, requests } = fixture(2, [
        async (request) => {
          sentAt.push(Date.now() - origin);
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return {
            cursor: request.throughSequence,
            leaseRenewAfterMillis: 60_000,
            terminal: false,
          };
        },
        async (request) => {
          sentAt.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      const ingest = startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(40);
      events.push(delta(3));
      ingest.wake();
      ingest.wake();
      expect(requests).toHaveLength(1);

      releaseFirst();
      await vi.advanceTimersByTimeAsync(0);

      expect(requests).toHaveLength(2);
      expect(sentAt).toEqual([0, 40]);
      expect(
        (requests[1]!.events as Array<{ id: number }>).map((event) => event.id),
      ).toEqual([3]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not bypass exponential backoff on wake and resumes waking after recovery', async () => {
    vi.useFakeTimers();
    try {
      const origin = 1_000_000;
      vi.setSystemTime(origin);
      let releaseFail!: () => void;
      let releaseRetry!: () => void;
      const sentAt: number[] = [];
      const { session, events, requests } = fixture(2, [
        async () => {
          sentAt.push(Date.now() - origin);
          await new Promise<void>((resolve) => {
            releaseFail = resolve;
          });
          throw new ManagedSessionStoreTransportError('offline');
        },
        async (request) => {
          sentAt.push(Date.now() - origin);
          await new Promise<void>((resolve) => {
            releaseRetry = resolve;
          });
          return {
            cursor: request.throughSequence,
            leaseRenewAfterMillis: 60_000,
            terminal: false,
          };
        },
        async (request) => {
          sentAt.push(Date.now() - origin);
          return settled(request);
        },
      ]);

      const ingest = startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);

      // Wake while failing push is in flight must not trigger a 0ms retry.
      ingest.wake();
      releaseFail();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);

      // Wake while idle inside the 250ms backoff window must also be ignored.
      await vi.advanceTimersByTimeAsync(100);
      ingest.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);

      // Once the retry is in flight, a wake arriving before it resolves drains
      // immediately after the retry succeeds.
      await vi.advanceTimersByTimeAsync(150);
      expect(requests).toHaveLength(2);
      events.push(delta(3));
      ingest.wake();
      releaseRetry();
      await vi.advanceTimersByTimeAsync(0);

      expect(requests).toHaveLength(3);
      expect(sentAt).toEqual([0, 250, 250]);
      expect(session.streams.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores wake after pause or stop', async () => {
    vi.useFakeTimers();
    try {
      const { session, events, requests } = fixture(1, [settled]);
      const ingest = startHostedEventIngest({
        session,
        sessionId: 'session-1',
        epoch: 'epoch_1',
        promptId: PROMPT,
        turnId: 'turn_1',
        afterSequence: 1,
      });
      await vi.advanceTimersByTimeAsync(0);

      await ingest.pause();
      events.push(delta(2));
      ingest.wake();
      await vi.advanceTimersByTimeAsync(500);
      expect(requests).toHaveLength(0);

      ingest.stop();
      ingest.wake();
      await vi.advanceTimersByTimeAsync(500);
      expect(requests).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('POST /session/:id/events/push', () => {
  function app(session: HostedSession) {
    const server = express();
    server.use(express.json());
    registerHostedEventPushRoute(
      server,
      new Map([['session-1', session]]),
      'epoch_1',
    );
    return server;
  }

  const push = (session: HostedSession, body: Record<string, unknown>) =>
    request(app(session))
      .post('/session/session-1/events/push')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({
        turnId: 'turn_1',
        promptId: PROMPT,
        eventEpoch: 'epoch_1',
        afterSequence: 1,
        ...body,
      });

  it("starts a pusher from the cursor and replaces the prompt's earlier one", async () => {
    const { session, requests } = fixture(3, [settled]);
    Object.assign(session, { clientId: 'client-1' });
    const earlier = { stop: vi.fn() };
    session.eventIngests = new Map([[PROMPT, earlier as never]]);

    const response = await push(session, {});

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: true, promptId: PROMPT });
    expect(earlier.stop).toHaveBeenCalled();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      eventEpoch: 'epoch_1',
      turnId: 'turn_1',
      promptId: PROMPT,
      afterSequence: 1,
      throughSequence: 3,
    });
  });

  it('accepts an unattached push without X-Qwen-Client-Id while still rejecting empty or foreign ids', async () => {
    const { session, requests } = fixture(3, [settled]);
    Object.assign(session, { clientId: 'client-1' });
    const earlier = { stop: vi.fn() };
    session.eventIngests = new Map([[PROMPT, earlier as never]]);

    const emptyClientId = await request(app(session))
      .post('/session/session-1/events/push')
      .set('X-Qwen-Client-Id', '')
      .send({
        turnId: 'turn_1',
        promptId: PROMPT,
        eventEpoch: 'epoch_1',
        afterSequence: 1,
      });
    expect(emptyClientId.status).toBe(404);
    expect(earlier.stop).not.toHaveBeenCalled();

    const response = await request(app(session))
      .post('/session/session-1/events/push')
      .send({
        turnId: 'turn_1',
        promptId: PROMPT,
        eventEpoch: 'epoch_1',
        afterSequence: 1,
      });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: true, promptId: PROMPT });
    expect(earlier.stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      eventEpoch: 'epoch_1',
      turnId: 'turn_1',
      promptId: PROMPT,
      afterSequence: 1,
      throughSequence: 3,
    });
  });

  it('refuses another client, another epoch, a cursor past the journal and a bad body', async () => {
    const { session, requests } = fixture(3, []);
    Object.assign(session, { clientId: 'client-1' });

    const foreign = await request(app(session))
      .post('/session/session-1/events/push')
      .set('X-Qwen-Client-Id', 'client-2')
      .send({});
    expect(foreign.status).toBe(404);
    expect((await push(session, { eventEpoch: 'epoch_0' })).body.code).toBe(
      'hosted_event_epoch_mismatch',
    );
    expect((await push(session, { afterSequence: 4 })).body.code).toBe(
      'invalid_event_cursor',
    );
    for (const invalid of [
      { turnId: '' },
      { promptId: 'not-a-uuid' },
      { afterSequence: -1 },
      { afterSequence: 1.5 },
    ])
      expect((await push(session, invalid)).body.code).toBe(
        'invalid_hosted_event_delivery',
      );
    expect(requests).toHaveLength(0);
    expect(session.eventIngests).toBeUndefined();
  });

  it('refuses a Session without a Session Store', async () => {
    const { session } = fixture(3, []);
    Object.assign(session, { clientId: 'client-1', stores: undefined });

    expect((await push(session, {})).body.code).toBe(
      'hosted_event_ingest_unavailable',
    );
  });

  it('accepts a cursor up to observedSequenceHighWater after writesStopped rewinds committedSequence', async () => {
    const { session } = fixture(1, []);
    Object.assign(session, { clientId: 'client-1' });
    Object.defineProperty(
      session.managed.authority,
      'observedSequenceHighWater',
      {
        value: 3,
        configurable: true,
      },
    );

    expect((await push(session, { afterSequence: 3 })).status).toBe(202);
    expect((await push(session, { afterSequence: 4 })).body.code).toBe(
      'invalid_event_cursor',
    );
  });
});
