/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ServerResponse, type Server } from 'node:http';
import { expect, vi } from 'vitest';
import { getActiveSseCount } from '../routes/sse-events.js';

// ── Shared SSE reaper fixtures (issue #17554, follow-up 4) ──────────
// The reaper suites used to paste near-identical write spies, deadline
// read loops, and slot-release polls; these helpers are the single copy
// of the forced-stall write model (swallow post-stall writes; eviction
// frame passes or throws) and of the deadline read loop. Deliberately
// inline exceptions, NOT copies of the helper: the one-shot backpressure
// spy (clears via a delayed 'drain' emit), the stall-then-passthrough spy
// (passes EVERY post-stall frame, unlike the helper's swallow model), and
// the eviction-payload frame parser in the drain-stall test.

type SseWriteCallback = (error?: Error | null) => void;
type SseWriteFn = (
  this: ServerResponse,
  chunk: string | Uint8Array,
  encodingOrCb?: BufferEncoding | SseWriteCallback,
  cb?: SseWriteCallback,
) => boolean;
const originalSseWrite = ServerResponse.prototype
  .write as unknown as SseWriteFn;

/**
 * Forced-stall write spy: the first write containing `stallMarker` reports
 * backpressure and is swallowed (the kernel buffer stays empty, so no
 * natural drain can clear the stall stamp); every later write except the
 * terminal eviction frame keeps returning false. The eviction frame either
 * passes through to the real write ('pass', so a reading client sees it) or
 * throws EPIPE ('throw', driving the immediate-RST branch).
 */
export function spyOnForcedSseStall(opts: {
  stallMarker: string;
  evicted?: 'pass' | 'throw';
}) {
  const evicted = opts.evicted ?? 'pass';
  const writeSpy = vi.spyOn(ServerResponse.prototype, 'write');
  let stalled = false;
  writeSpy.mockImplementation(function (
    this: ServerResponse,
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | SseWriteCallback,
    cb?: SseWriteCallback,
  ): boolean {
    const text = typeof chunk === 'string' ? chunk : chunk.toString();
    if (!stalled && text.includes(opts.stallMarker)) {
      stalled = true;
      return false;
    }
    if (stalled && !text.includes('event: client_evicted')) {
      return false;
    }
    if (stalled && evicted === 'throw') {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    }
    return typeof encodingOrCb === 'function'
      ? originalSseWrite.call(this, chunk, encodingOrCb)
      : originalSseWrite.call(this, chunk, encodingOrCb, cb);
  });
  return { writeSpy, isStalled: () => stalled };
}

/**
 * Deadline-protected SSE reader: reads until every marker appears in the
 * accumulated text, the stream ends, or the deadline passes. Keeps ONE
 * pending read across wake ticks — a timed-out race reuses the same read
 * next iteration instead of abandoning it, so no frame is swallowed by a
 * dangling read promise.
 */
export async function readSseUntilMarker(
  body: ReadableStream<Uint8Array>,
  markers: string[],
  deadlineMs: number,
): Promise<{ sawMarker: boolean; ended: boolean; text: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + deadlineMs;
  const WAKE = Symbol('wake');
  let pending: Promise<{ value?: Uint8Array; done: boolean }> | undefined;
  let text = '';
  let sawMarker = false;
  let ended = false;
  try {
    while (Date.now() < deadline && !sawMarker && !ended) {
      pending ??= reader.read();
      const chunk = await Promise.race([
        pending,
        new Promise<typeof WAKE>((r) => setTimeout(() => r(WAKE), 200)),
      ]);
      if (chunk === WAKE) continue;
      pending = undefined;
      if (chunk.done) {
        ended = true;
        break;
      }
      text += decoder.decode(chunk.value, { stream: true });
      if (markers.every((marker) => text.includes(marker))) sawMarker = true;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { sawMarker, ended, text };
}

/**
 * Poll until the shared SSE slot count returns to baseline and, when a
 * server is given, all its connections are gone. A leaked slot never
 * converges; the final expectations fail with the actual counts.
 */
export async function expectSseSlotReleased(
  beforeActive: number,
  server?: Server,
): Promise<void> {
  const connectionCount = async () =>
    server
      ? new Promise<number>((resolve) =>
          server.getConnections((_err, count) => resolve(count)),
        )
      : 0;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (
      getActiveSseCount() === beforeActive &&
      (await connectionCount()) === 0
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(getActiveSseCount()).toBe(beforeActive);
  expect(await connectionCount()).toBe(0);
}
