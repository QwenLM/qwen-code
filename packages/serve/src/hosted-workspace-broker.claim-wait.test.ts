/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerTransportError,
} from './hosted-workspace-broker.js';

// The fake clock does not drive the promise timers between two status reads.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) =>
    new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
}));

const LIVE = new AbortController().signal;
const refusal = { status: 503, code: 'runtime_reconcile_in_progress' };

type Stage = 'prepare' | 'start' | 'status' | 'cancel' | 'acknowledge';

let begun: number;
/** Until when the claim of a lost Broker refuses each kind of request. */
let heldUntil: Partial<Record<Stage, number>>;
/** From when until when each kind of request gets no answer, and how. */
let lost: Partial<Record<Stage, readonly [from: number, to: number]>>;
let failure: () => Response | Promise<Response>;
/** The requests that met no claim, and the time of the first of each kind. */
let reached: Stage[];
let fetchCalls: number;
let firstAsked: Partial<Record<Stage, number>>;
let state: 'prepared' | 'executing' | 'settled';
/** Whether the tool still runs when its start is answered. */
let slow: boolean;
/** What a status read of a running tool answers. */
let answers: 'settled' | 'executing';
/** How many repeated starts it takes to replace the lost Broker of a tool. */
let resumable: number;

const elapsed = () => Date.now() - begun;
const reachedCount = (stage: Stage) =>
  reached.filter((item) => item === stage).length;

/** The Broker refuses a request over a held claim before the Worker sees it. */
function answer(url: URL, method: string): Response | Promise<Response> {
  const stage = (
    url.pathname.endsWith(':prepare')
      ? 'prepare'
      : method === 'GET'
        ? 'status'
        : url.pathname.split(':').at(-1)
  ) as Stage;
  firstAsked[stage] ??= elapsed();
  const [from, to] = lost[stage] ?? [0, 0];
  if (elapsed() >= from && elapsed() < to) return failure();
  if (elapsed() < (heldUntil[stage] ?? 0))
    return Response.json(
      {
        error: 'Another Broker owns Runtime recovery',
        code: refusal.code,
        retryable: true,
      },
      { status: refusal.status },
    );
  reached.push(stage);
  if (stage === 'prepare') state = 'prepared';
  if (stage === 'start' && state === 'executing') {
    resumable--;
    if (resumable === 0) answers = 'settled';
  } else if (stage === 'start') state = slow ? 'executing' : 'settled';
  const cancelled = stage === 'cancel';
  if (cancelled) state = 'settled';
  else if (stage === 'status' && state === 'executing') state = answers;
  return Response.json({
    protocolVersion: 1,
    harnessSessionId: 'session',
    runtimeSessionId: 'turn',
    executionCallId: 'execution',
    runtimeBindingId: 'binding',
    bindingGeneration: '1',
    acknowledged: true,
    ...(stage === 'status' && resumable > 0 ? { resumable: true } : {}),
    status: {
      state,
      ...(state === 'settled'
        ? {
            result: {
              executionStatus: cancelled ? 'cancelled' : 'success',
              responseParts: [],
            },
          }
        : {}),
    },
  });
}

const broker = new HostedWorkspaceBroker(
  { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
  { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
  'turn',
);
const execute = (signal = LIVE, claimWaitMs: number | undefined = 180_000) =>
  broker.execute('execution', '{}', signal, 600_000, false, false, claimWaitMs);
const executeV3 = (signal = LIVE) =>
  broker.executeV3('execution', '{}', 'publication', 'token', signal);
const prepare = (signal = LIVE) =>
  broker.prepare('call', 'digest', undefined, 'prompt', signal);
const prepareV3 = (signal = LIVE) =>
  broker.prepareV3('call', 'args', 'digest', 'publication', 'prompt', signal);
const acknowledge = (signal = LIVE) =>
  broker.acknowledge(
    'execution',
    {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'committed',
      historyRevision: 1,
    } as unknown as Parameters<HostedWorkspaceBroker['acknowledge']>[1],
    signal,
  );

const dropped = () => Promise.reject(new TypeError('fetch failed'));
const rejected = (status: number, code: string) => () =>
  Response.json({ error: 'failed', code, retryable: false }, { status });

/** What the call ends with, and when. */
async function outcome(call: Promise<unknown>, advanceMs = 200_000) {
  const ended = call.then(
    (value) => ({ value, at: elapsed() }),
    (error: unknown) => ({ error, at: elapsed() }),
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  return ended as Promise<{ value?: unknown; error?: unknown; at: number }>;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  begun = Date.now();
  heldUntil = {};
  lost = {};
  failure = dropped;
  reached = [];
  fetchCalls = 0;
  firstAsked = {};
  state = 'prepared';
  slow = false;
  answers = 'settled';
  resumable = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      fetchCalls++;
      return answer(new URL(String(input)), init?.method ?? 'GET');
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['prepare', 'a reservation', prepare],
  ['prepare', 'a publication reservation', prepareV3],
  ['start', 'a tool start', execute],
  ['start', 'a publication tool start', executeV3],
  ['status', 'a running tool', execute],
  ['status', 'a running publication tool', executeV3],
  ['acknowledge', 'an acknowledgement', acknowledge],
] as const)(
  'waits out a claim on %s for %s and runs it once',
  async (stage, _name, call) => {
    slow = stage === 'status';
    // One claim lease and one recovery that uses its whole deadline.
    heldUntil[stage] = 150_000;

    const ended = await outcome(call());

    expect(ended.error).toBeUndefined();
    expect(ended.at).toBeGreaterThanOrEqual(150_000);
    expect(ended.at).toBeLessThan(151_000);
    expect(reachedCount(stage)).toBe(1);
    expect(reachedCount('cancel')).toBe(0);
    expect(reachedCount('start')).toBeLessThanOrEqual(1);
  },
);

it.each([
  ['a tool', execute],
  ['a publication tool', executeV3],
])(
  'reports a start of %s that is refused to the last as never started',
  async (_name, call) => {
    heldUntil.start = Infinity;

    const ended = await outcome(call());

    expect(ended.error).toMatchObject(refusal);
    expect(ended.at).toBeLessThanOrEqual(180_000);
    // The record would stay `prepared` for as long as anyone asks.
    expect(reached).toEqual([]);
    expect(firstAsked.status).toBeUndefined();
  },
);

it('keeps the request budget for a caller outside a Turn', async () => {
  heldUntil.start = Infinity;

  const ended = await outcome(broker.execute('execution', '{}', LIVE), 40_000);

  expect(ended.error).toMatchObject(refusal);
  expect(ended.at).toBeLessThanOrEqual(30_000);
  expect(firstAsked.status).toBeUndefined();
});

it.each([
  ['a tool', execute],
  ['a publication tool', executeV3],
])(
  'cancels %s at once while its status read is refused',
  async (_name, call) => {
    slow = true;
    heldUntil.status = Infinity;
    heldUntil.cancel = 150_000;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10_000);

    const ended = await outcome(call(controller.signal));

    expect(firstAsked.cancel).toBe(10_000);
    // The cancel itself waits out the claim, too.
    expect(ended.value).toMatchObject({ executionStatus: 'cancelled' });
    expect(ended.at).toBeLessThan(151_000);
    expect(reached).toEqual(['start', 'cancel']);
  },
);

it.each([
  ['a tool', execute],
  ['a publication tool', executeV3],
])(
  'cancels %s whose start is refused without starting it',
  async (_name, call) => {
    heldUntil.start = Infinity;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10_000);

    const ended = await outcome(call(controller.signal));

    expect(ended).toMatchObject({
      value: { executionStatus: 'cancelled' },
      at: 10_000,
    });
    expect(reached).toEqual(['cancel']);
  },
);

it.each([
  ['prepare', 'a reservation', prepare],
  ['prepare', 'a publication reservation', prepareV3],
  ['acknowledge', 'an acknowledgement', acknowledge],
] as const)(
  'stops repeating a refused %s for %s when the Turn is cancelled',
  async (stage, _name, call) => {
    heldUntil[stage] = Infinity;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10_000);

    const ended = await outcome(call(controller.signal));

    expect(ended.error).toMatchObject(refusal);
    expect(ended.at).toBe(10_000);
    expect(reached).toEqual([]);
  },
);

const tools = [
  ['a tool', execute],
  ['a publication tool', executeV3],
] as const;

it.each(
  tools.flatMap(([name, call]) =>
    (
      [
        ['a broken connection', dropped],
        [
          'no reply',
          () =>
            new Promise<Response>((_, reject) =>
              setTimeout(
                () => reject(new DOMException('timed out', 'TimeoutError')),
                30_000,
              ),
            ),
        ],
        [
          'the error page of a proxy',
          () => new Response('<html></html>', { status: 502 }),
        ],
        ['a Broker error', rejected(500, 'runtime_broker_internal_error')],
        ['an unreachable Worker', rejected(503, 'managed_runtime_unavailable')],
      ] as const
    ).map(([fault, reply]) => [fault, name, reply, call] as const),
  ),
)('reads the status again after %s for %s', async (_, _name, reply, call) => {
  slow = true;
  failure = reply;
  lost.status = [0, 110_000];

  const ended = await outcome(call());

  expect(ended.value).toMatchObject({ executionStatus: 'success' });
  expect(ended.at).toBeGreaterThanOrEqual(110_000);
  expect(reached).toEqual(['start', 'status']);
});

it.each(tools)(
  'gives up on %s that gets no answer for the whole wait',
  async (_, call) => {
    slow = true;
    // An answer after 100 s starts the wait again.
    answers = 'executing';
    lost.status = [100_000, Infinity];

    const ended = await outcome(call(), 300_000);

    expect(ended.error).toBeInstanceOf(HostedWorkspaceBrokerTransportError);
    expect(ended.at).toBeGreaterThanOrEqual(249_000);
    expect(ended.at).toBeLessThan(281_000);
    expect(reachedCount('cancel')).toBe(0);
  },
);

it.each(tools)(
  'ends %s at once on a definite answer to a status read',
  async (_, call) => {
    slow = true;
    failure = rejected(409, 'runtime_execution_conflict');
    lost.status = [0, Infinity];

    const ended = await outcome(call());

    expect(ended.error).toMatchObject({ code: 'runtime_execution_conflict' });
    expect(ended.at).toBeLessThan(1_000);
  },
);

it('reports the lost read when the observation window ends first', async () => {
  slow = true;
  lost.status = [0, Infinity];

  const ended = await outcome(
    broker.execute('execution', '{}', LIVE, 60_000, false, false, 180_000),
  );

  expect(ended.error).toBeInstanceOf(HostedWorkspaceBrokerTransportError);
  expect(ended.at).toBeLessThan(61_000);
});

it('leaves a lost status read to a caller outside a Turn', async () => {
  slow = true;
  lost.status = [0, Infinity];

  const ended = await outcome(broker.execute('execution', '{}', LIVE));

  expect(ended.error).toBeInstanceOf(HostedWorkspaceBrokerTransportError);
  expect(ended.at).toBeLessThan(1_000);
});

it.each(tools)('sends the cancel of %s until it arrives', async (_, call) => {
  slow = true;
  answers = 'executing';
  lost = { status: [5_000, 60_000], cancel: [0, 60_000] };
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10_000);

  const ended = await outcome(call(controller.signal));

  expect(firstAsked.cancel).toBeLessThan(10_500);
  expect(ended.value).toMatchObject({ executionStatus: 'cancelled' });
  expect(ended.at).toBeLessThan(61_000);
  expect(reachedCount('cancel')).toBe(1);
});

it('hands its grant to the next Broker of a running publication tool', async () => {
  slow = true;
  answers = 'executing';
  // The first repeat finds the claim of the lost Broker still held.
  resumable = 2;

  const ended = await outcome(executeV3());

  expect(ended.value).toMatchObject({ executionStatus: 'success' });
  expect(reachedCount('start')).toBe(3);
  expect(ended.at).toBeGreaterThanOrEqual(2_000);
  expect(ended.at).toBeLessThan(3_000);
});

it('cancels a tool whose repeated start is still refused', async () => {
  slow = true;
  answers = 'executing';
  resumable = 1;
  const abort = new AbortController();
  // The first start is answered, and its repeat meets a claim.
  setTimeout(() => (heldUntil.start = 150_000), 50);
  setTimeout(() => abort.abort(), 5_000);

  const ended = await outcome(executeV3(abort.signal));

  expect(reachedCount('start')).toBe(1);
  expect(ended.value).toMatchObject({ executionStatus: 'cancelled' });
  expect(firstAsked.cancel).toBeLessThan(6_000);
});

const deduplicated = [
  ['prepare', 'a reservation', prepare],
  ['prepare', 'a publication reservation', prepareV3],
  ['acknowledge', 'an acknowledgement', acknowledge],
] as const;

it.each(deduplicated)(
  'repeats an unanswered %s for %s with backoff and jitter',
  async (stage, _, call) => {
    lost[stage] = [0, 140_000];

    const ended = await outcome(call());

    expect(ended.error).toBeUndefined();
    expect(ended.at).toBeLessThan(145_000);
    expect(fetchCalls).toBeLessThan(80);
    expect(reached).toEqual([stage]);
  },
);

it.each(deduplicated)(
  'shares one wait between the lost replies and the refusals of %s for %s',
  async (stage, _, call) => {
    lost[stage] = [0, 100_000];
    heldUntil[stage] = Infinity;

    const refused = await outcome(call(), 400_000);

    expect(refused.error).toMatchObject(refusal);
    expect(refused.at).toBeLessThanOrEqual(180_000);

    begun = Date.now();
    lost[stage] = [120_000, Infinity];
    heldUntil[stage] = 120_000;

    const unanswered = await outcome(call(), 400_000);

    expect(unanswered.error).toBeInstanceOf(TypeError);
    expect(unanswered.at).toBeLessThanOrEqual(180_000);
  },
);

it.each(deduplicated)(
  'stops repeating an unanswered %s for %s immediately when the Turn is cancelled during backoff',
  async (stage, _, call) => {
    lost[stage] = [0, Infinity];
    const controller = new AbortController();
    let callsAtAbort = 0;
    setTimeout(() => {
      callsAtAbort = fetchCalls;
      controller.abort();
    }, 10_000);

    const ended = await outcome(call(controller.signal));

    expect(ended.error).toBeInstanceOf(TypeError);
    expect(ended.at).toBeLessThanOrEqual(10_050);
    expect(fetchCalls).toBe(callsAtAbort);
  },
);
