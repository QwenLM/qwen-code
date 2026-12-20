/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { ManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { managedSessionStoreFetch } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-store-fetch.js';
import { writeStderrLineSafe } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';

export { HOSTED_TURN_RECEIVED_HEADER } from './hosted-harness-contract.js';
const LOOP_DELAY_INTERVAL_MS = 5_000;

interface HostedTiming {
  readonly kind: 'Turn' | 'cold open';
  readonly sessionId: unknown;
  readonly promptId?: unknown;
  receivedAt: number;
  loop: ReturnType<typeof performance.eventLoopUtilization>;
  marks: Record<string, number>;
  store: Array<{ call: string; at: number; ms?: number }>;
  done: boolean;
  /** The line times queued input joining the Turn, not the Turn's start. */
  guidance?: boolean;
}

const current = new AsyncLocalStorage<HostedTiming>();
let loopDelayStarted = false;

function reportLoopDelay(): void {
  if (loopDelayStarted) return;
  loopDelayStarted = true;
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let loop = performance.eventLoopUtilization();
  const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e6);
  setInterval(() => {
    const now = performance.eventLoopUtilization();
    writeStderrLineSafe(
      `qwen serve debug: Hosted event loop delay ${JSON.stringify({
        at: Date.now(),
        p50: ms(delay.percentile(50)),
        p95: ms(delay.percentile(95)),
        max: ms(delay.max),
        utilization: Number(
          performance.eventLoopUtilization(now, loop).utilization.toFixed(3),
        ),
      })}`,
    );
    delay.reset();
    loop = now;
  }, LOOP_DELAY_INTERVAL_MS).unref();
}

/**
 * With QWEN_SERVE_DEBUG set, times a prompt from its receipt to the first model
 * event and writes one stderr line for it. Wall-clock times, so the line can be
 * joined with the control plane's, MySQL's and the model's own records.
 */
export function runHostedTurnTiming<T>(
  sessionId: string,
  promptId: unknown,
  received: string | undefined,
  run: () => T,
): T {
  if (!isServeDebugMode()) return run();
  reportLoopDelay();
  const now = Date.now();
  const receivedAt = Number(received) || now;
  return current.run(
    {
      kind: 'Turn',
      sessionId,
      promptId,
      receivedAt,
      loop: performance.eventLoopUtilization(),
      marks: { route: now - receivedAt },
      store: [],
      done: false,
    },
    run,
  );
}

/**
 * The same for a create or load, from its route to the release of its cold-open
 * slot. One that never takes a slot writes no line.
 */
export function runHostedOpenTiming(sessionId: unknown, run: () => void): void {
  if (!isServeDebugMode()) return run();
  reportLoopDelay();
  current.run(
    {
      kind: 'cold open',
      sessionId,
      receivedAt: Date.now(),
      loop: performance.eventLoopUtilization(),
      marks: {},
      store: [],
      done: false,
    },
    run,
  );
}

// An open can start a Turn's work, which must not mark or end the open's line.
function mark(kind: HostedTiming['kind'], name: string): void {
  const timing = current.getStore();
  if (timing?.kind === kind && !timing.done)
    timing.marks[name] ??= Date.now() - timing.receivedAt;
}

function finish(
  kind: HostedTiming['kind'],
  name: string,
  status?: number,
): void {
  const timing = current.getStore();
  if (timing?.kind !== kind || timing.done) return;
  mark(kind, name);
  timing.done = true;
  const { sessionId, promptId, receivedAt, marks, store } = timing;
  const loop = performance.eventLoopUtilization(timing.loop);
  const line = timing.guidance ? 'guidance' : kind;
  writeStderrLineSafe(
    `qwen serve debug: Hosted ${line} timing ${JSON.stringify({
      sessionId,
      promptId,
      receivedAt,
      status,
      marks,
      loopBusyMs: Math.round(loop.active),
      loopUtilization: Number(loop.utilization.toFixed(3)),
      store,
    })}`,
  );
}

/** Records the first time the current Turn reaches `name`. */
export const markHostedTurn = (name: string): void => mark('Turn', name);
/** A guidance line runs on to the next reply's first text. */
export const finishHostedTurnTiming = (name: string): void =>
  name === 'firstEvent' && current.getStore()?.guidance
    ? mark('Turn', name)
    : finish('Turn', name);

/**
 * Runs the claim that ends a reply. When it returns queued messages, the
 * Turn's line, already written, restarts as a guidance line: from this claim
 * to the first text of the reply that answers them.
 */
export async function timeHostedGuidanceClaim<T>(
  claim: () => Promise<readonly T[]>,
): Promise<readonly T[]> {
  const timing = current.getStore();
  if (timing?.kind !== 'Turn' || !timing.done) return claim();
  Object.assign(timing, {
    guidance: true,
    receivedAt: Date.now(),
    loop: performance.eventLoopUtilization(),
    marks: {},
    store: [],
    done: false,
  });
  let claimed: readonly T[] = [];
  try {
    claimed = await claim();
  } finally {
    if (claimed.length) mark('Turn', 'claimed');
    else timing.done = true;
  }
  return claimed;
}
export const markHostedOpen = (name: string): void => mark('cold open', name);
export const finishHostedOpenTiming = (name: string, status?: number): void =>
  finish('cold open', name, status);

/**
 * Marks `writer` when the store has opened the journal, and `journal` when the
 * journal has first been read back, so the restore splits into its stages.
 */
export function timedHostedJournalStore(
  store: ManagedSessionJournalStore,
): ManagedSessionJournalStore {
  return {
    async open(request) {
      const journal = await store.open(request);
      markHostedOpen('writer');
      const read = journal.read.bind(journal);
      journal.read = async (options) => {
        const scan = await read(options);
        markHostedOpen('journal');
        return scan;
      };
      return journal;
    },
  };
}

/** Adds the Session Store calls of the current Turn or open to its line. */
export const hostedTurnStoreFetch: typeof fetch = async (input, init) => {
  const timing = current.getStore();
  if (!timing || timing.done) return managedSessionStoreFetch(input, init);
  const started = Date.now();
  const entry: HostedTiming['store'][number] = {
    call: `${init?.method ?? 'GET'} ${new URL(String(input)).pathname.replace(/^.*\/sessions\/[^/]+/u, '')}`,
    at: started - timing.receivedAt,
  };
  timing.store.push(entry);
  try {
    return await managedSessionStoreFetch(input, init);
  } finally {
    // A guidance line can restart the clock while this call is in flight.
    entry.ms = Date.now() - started;
  }
};
