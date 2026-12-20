/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';

export async function abortableProviderStream(
  pending: Promise<AsyncGenerator<GenerateContentResponse>>,
  signal?: AbortSignal,
): Promise<AsyncGenerator<GenerateContentResponse>> {
  if (!signal) return pending;

  // One abort listener per phase rather than per chunk: listener churn on
  // every chunk was a measurable share of streaming CPU. The shared
  // rejectWait/abortImmediate slots assume at most one wait() in flight,
  // which the generator body guarantees by awaiting each one in turn.
  let rejectWait: ((reason: unknown) => void) | undefined;
  let abortImmediate: ReturnType<typeof setImmediate> | undefined;
  const onAbort = () => {
    clearImmediate(abortImmediate);
    // Let a cooperative provider report its original error this turn.
    abortImmediate = setImmediate(() => rejectWait?.(signal.reason));
  };
  const wait = async <T>(operation: Promise<T>): Promise<T> => {
    try {
      const result = await new Promise<T>((resolve, reject) => {
        rejectWait = reject;
        if (signal.aborted) onAbort();
        operation.then(resolve, reject);
      });
      signal.throwIfAborted();
      return result;
    } finally {
      rejectWait = undefined;
      clearImmediate(abortImmediate);
    }
  };

  let stream: AsyncGenerator<GenerateContentResponse>;
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    stream = await wait(pending);
  } catch (error) {
    if (signal.aborted) {
      void pending.then((late) => late.return(undefined)).catch(() => {});
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }

  return (async function* () {
    let finished = false;
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        let next: IteratorResult<GenerateContentResponse>;
        try {
          next = await wait(stream.next());
        } catch (error) {
          // Iterator failures already own their cleanup; preserve their error.
          finished = !signal.aborted;
          throw error;
        }
        if (next.done) {
          finished = true;
          return;
        }
        yield next.value;
      }
    } finally {
      try {
        if (!finished) {
          // A provider's return can queue behind the next() that ignored abort.
          // Let the chat unwind and release its send lock without waiting for it.
          const closing = Promise.resolve().then(() =>
            stream.return(undefined),
          );
          if (signal.aborted) void closing.catch(() => {});
          else await wait(closing);
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    }
  })();
}
