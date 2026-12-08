/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';

/** When the work poll received the prompt, in epoch milliseconds. */
export const HOSTED_TURN_RECEIVED_HEADER = 'x-qwen-turn-received-at';
const LOOP_DELAY_INTERVAL_MS = 10_000;

interface HostedTurnTiming {
  readonly sessionId: string;
  readonly promptId: unknown;
  readonly receivedAt: number;
  readonly loop: ReturnType<typeof performance.eventLoopUtilization>;
  readonly marks: Record<string, number>;
  readonly store: Array<{ call: string; at: number; ms?: number }>;
  done: boolean;
}

const current = new AsyncLocalStorage<HostedTurnTiming>();
let loopDelayStarted = false;

function reportLoopDelay(): void {
  if (loopDelayStarted) return;
  loopDelayStarted = true;
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e6);
  setInterval(() => {
    writeStderrLineSafe(
      `qwen serve debug: Hosted event loop delay ${JSON.stringify({
        at: Date.now(),
        p50: ms(delay.percentile(50)),
        p95: ms(delay.percentile(95)),
        max: ms(delay.max),
      })}`,
    );
    delay.reset();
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

/** Records the first time the current Turn reaches `name`. */
export function markHostedTurn(name: string): void {
  const timing = current.getStore();
  if (timing && !timing.done)
    timing.marks[name] ??= Date.now() - timing.receivedAt;
}

export function finishHostedTurnTiming(name: string): void {
  const timing = current.getStore();
  if (!timing || timing.done) return;
  markHostedTurn(name);
  timing.done = true;
  const { sessionId, promptId, receivedAt, marks, store } = timing;
  const loop = performance.eventLoopUtilization(timing.loop);
  writeStderrLineSafe(
    `qwen serve debug: Hosted Turn timing ${JSON.stringify({
      sessionId,
      promptId,
      receivedAt,
      marks,
      loopBusyMs: Math.round(loop.active),
      loopUtilization: Number(loop.utilization.toFixed(3)),
      store,
    })}`,
  );
}

/** Adds the current Turn's Session Store calls to its timing line. */
export const hostedTurnStoreFetch: typeof fetch = async (input, init) => {
  const timing = current.getStore();
  if (!timing || timing.done) return fetch(input, init);
  const at = Date.now() - timing.receivedAt;
  const entry: HostedTurnTiming['store'][number] = {
    call: `${init?.method ?? 'GET'} ${new URL(String(input)).pathname.replace(/^.*\/sessions\/[^/]+/u, '')}`,
    at,
  };
  timing.store.push(entry);
  try {
    return await fetch(input, init);
  } finally {
    entry.ms = Date.now() - timing.receivedAt - at;
  }
};
