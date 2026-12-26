/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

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
/** The requests that met no claim, and the time of the first of each kind. */
let reached: Stage[];
let firstAsked: Partial<Record<Stage, number>>;
let state: 'prepared' | 'executing' | 'settled';
/** Whether the tool still runs when its start is answered. */
let slow: boolean;

const elapsed = () => Date.now() - begun;
const reachedCount = (stage: Stage) =>
  reached.filter((item) => item === stage).length;

/** The Broker refuses a request over a held claim before the Worker sees it. */
function answer(url: URL, method: string): Response {
  const stage = (
    url.pathname.endsWith(':prepare')
      ? 'prepare'
      : method === 'GET'
        ? 'status'
        : url.pathname.split(':').at(-1)
  ) as Stage;
  firstAsked[stage] ??= elapsed();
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
  if (stage === 'start') state = slow ? 'executing' : 'settled';
  const cancelled = stage === 'cancel';
  if (cancelled || (stage === 'status' && state === 'executing'))
    state = 'settled';
  return Response.json({
    protocolVersion: 1,
    harnessSessionId: 'session',
    runtimeSessionId: 'turn',
    executionCallId: 'execution',
    runtimeBindingId: 'binding',
    bindingGeneration: '1',
    acknowledged: true,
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
  broker.execute(
    'execution',
    '{}',
    signal,
    undefined,
    false,
    false,
    claimWaitMs,
  );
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
  reached = [];
  firstAsked = {};
  state = 'prepared';
  slow = false;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) =>
      answer(new URL(String(input)), init?.method ?? 'GET'),
    ),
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
