/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Coalesces consecutive `text` or `thinking` stream events into one delta per
 * window. Token-level deltas arrive far faster than a terminal frame, and every
 * one re-folds the history and re-parses the whole streaming markdown block —
 * the dominant source of streaming flicker. The window is the
 * renderer-shared STREAM_UPDATE_WINDOW_MS (src/ui/model/stream-aggregation.ts)
 * — ~16 renders/s, smooth to the eye, far below the delta rate — while any
 * other event flushes the pending text first so cross-kind ordering and
 * turn-boundary semantics are unchanged.
 */
import { STREAM_UPDATE_WINDOW_MS } from '../model/stream-aggregation.js';
import {
  createStreamPacer,
  STREAM_PACER_FRAME_MS,
} from '../model/stream-pacer.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

export interface BatchTextEventsOptions {
  /**
   * When true, yields the first delta in an idle window immediately (0ms TTFT
   * overhead) and coalesces subsequent deltas arriving within `windowMs`.
   */
  leading?: boolean;
  /**
   * When true, drains buffered text/thinking bursts across ~60fps paced slices
   * instead of dumping whole bursts in one frame, while still flushing 100%
   * synchronously on kind switches, tool calls, and turn completion.
   */
  smooth?: boolean;
}

export async function* batchTextEvents(
  events: AsyncIterable<OpenTuiStreamEvent>,
  windowMs: number = STREAM_UPDATE_WINDOW_MS,
  options?: BatchTextEventsOptions,
): AsyncGenerator<OpenTuiStreamEvent> {
  const leading = options?.leading ?? false;
  const smooth = options?.smooth ?? false;
  const effectiveWindowMs = smooth ? STREAM_PACER_FRAME_MS : windowMs;
  const pacer = smooth ? createStreamPacer(STREAM_PACER_FRAME_MS) : null;
  const it = events[Symbol.asyncIterator]();
  let fetch: Promise<IteratorResult<OpenTuiStreamEvent>> | null = null;
  let pendingKind: 'text' | 'thinking' | null = null;
  let pending = '';
  let deadline = 0;
  let nextLeadingAt = 0;
  try {
    for (;;) {
      if (!fetch) fetch = it.next();
      let result: IteratorResult<OpenTuiStreamEvent>;
      if (pendingKind === null) {
        result = await fetch;
        fetch = null;
      } else {
        // Race the next event against the window deadline; when the timer
        // wins, the in-flight fetch stays parked and is reused next round.
        // Clear the timer when fetch wins to avoid accumulating timers per delta.
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const timer = new Promise<null>((resolve) => {
          timerId = setTimeout(
            () => resolve(null),
            Math.max(0, deadline - Date.now()),
          );
        });
        const winner = await Promise.race([fetch.then((r) => r), timer]);
        if (timerId !== undefined) clearTimeout(timerId);
        if (winner === null) {
          const now = Date.now();
          if (pacer) {
            const { emit, rest } = pacer.takeSlice(pending, now);
            yield { type: pendingKind, delta: emit };
            if (rest.length > 0) {
              pending = rest;
              deadline = now + STREAM_PACER_FRAME_MS;
            } else {
              pendingKind = null;
              pending = '';
              nextLeadingAt = now + effectiveWindowMs;
            }
          } else {
            yield { type: pendingKind, delta: pending };
            pendingKind = null;
            pending = '';
            nextLeadingAt = now + effectiveWindowMs;
          }
          continue;
        }
        result = winner;
        fetch = null;
      }
      if (result.done) {
        if (pendingKind !== null && pending.length > 0) {
          yield { type: pendingKind, delta: pending };
        }
        return;
      }
      const ev = result.value;
      if (ev.type === 'text' || ev.type === 'thinking') {
        const now = Date.now();
        pacer?.noteArrival(ev.delta.length, now);
        if (pendingKind === ev.type) {
          pending += ev.delta;
        } else {
          if (pendingKind !== null && pending.length > 0) {
            yield { type: pendingKind, delta: pending };
            pendingKind = null;
            pending = '';
          }
          pacer?.reset();
          if (pacer) {
            pacer.noteArrival(ev.delta.length, now);
          }
          if (leading && now >= nextLeadingAt) {
            if (pacer && ev.delta.length > 1) {
              const { emit, rest } = pacer.takeSlice(ev.delta, now);
              yield { type: ev.type, delta: emit };
              if (rest.length > 0) {
                pendingKind = ev.type;
                pending = rest;
                deadline = now + STREAM_PACER_FRAME_MS;
              } else {
                nextLeadingAt = now + effectiveWindowMs;
              }
            } else {
              yield ev;
              nextLeadingAt = now + effectiveWindowMs;
            }
          } else {
            pendingKind = ev.type;
            pending = ev.delta;
            deadline = leading ? nextLeadingAt : now + effectiveWindowMs;
          }
        }
      } else {
        if (pendingKind !== null && pending.length > 0) {
          yield { type: pendingKind, delta: pending };
          pendingKind = null;
          pending = '';
        }
        pacer?.reset();
        nextLeadingAt = 0;
        yield ev;
      }
    }
  } finally {
    // Consumer break/return: release the upstream generator so its cleanup
    // runs instead of leaving it suspended mid-stream.
    await it.return?.();
  }
}
