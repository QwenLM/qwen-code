/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** The longest a received byte waits before it is handed on. */
export const STREAM_READ_WINDOW_MS = 200;
// A stream opens with a few frames that carry no text (role, ping). Handing the
// first reads on at once keeps the first text prompt whatever precedes it.
const UNBATCHED_READS = 8;
const MAX_BATCH_BYTES = 64 * 1024;
const WAKE_GRID_MS = 50;

const wakes = new Map<number, Promise<undefined>>();

/**
 * Resolves within one window. Streams share the wakes on a fixed grid, which
 * saves event-loop turns; one wake for all of them would block the loop while
 * every stream is processed.
 */
function nextWake(): Promise<undefined> {
  const slot = Math.floor(
    (performance.now() + STREAM_READ_WINDOW_MS) / WAKE_GRID_MS,
  );
  let wake = wakes.get(slot);
  if (!wake) {
    wake = new Promise((resolve) => {
      setTimeout(
        () => {
          wakes.delete(slot);
          resolve(undefined);
        },
        slot * WAKE_GRID_MS - performance.now(),
      );
    });
    wakes.set(slot, wake);
  }
  return wake;
}

/**
 * Hands the bytes of `source` on in batches of up to one window. Only the
 * boundaries between reads change, so framing, split characters and order do
 * not matter here. A read after a pause as long as the window is handed on at
 * once, and the end of the source never waits for the window.
 */
export function batchStreamReads(
  source: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  // The read a finished batch left behind. A failure or the end stays in it
  // until the next pull, after the consumer has taken the bytes before it.
  let pending: ReturnType<typeof reader.read> | undefined;
  let reads = 0;
  let lastReadAt = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const first = await (pending ?? reader.read());
        pending = undefined;
        if (first.done) {
          controller.close();
          return;
        }
        const now = performance.now();
        const paused = now - lastReadAt >= STREAM_READ_WINDOW_MS;
        lastReadAt = now;
        reads += 1;
        if (reads <= UNBATCHED_READS || paused) {
          controller.enqueue(first.value);
          return;
        }
        const batch = [first.value];
        let bytes = first.value.byteLength;
        const due = nextWake();
        while (bytes < MAX_BATCH_BYTES) {
          pending = reader.read();
          const next = await Promise.race([pending, due]).catch(
            () => undefined,
          );
          if (next === undefined || next.done) break;
          pending = undefined;
          lastReadAt = performance.now();
          batch.push(next.value);
          bytes += next.value.byteLength;
        }
        controller.enqueue(Buffer.concat(batch));
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** Wraps a provider fetch so its event streams are read in batches. */
export function wrapFetchWithReadBatching(
  baseFetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    return response.body &&
      response.headers.get('content-type')?.includes('text/event-stream')
      ? new Response(batchStreamReads(response.body), response)
      : response;
  };
}
