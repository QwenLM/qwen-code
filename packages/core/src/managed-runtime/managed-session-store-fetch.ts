/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Readable } from 'node:stream';
import { request } from 'undici';
import type { Dispatcher } from 'undici';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * The Managed Session Store client's default `fetch`, sent through undici's
 * `request()`. The WHATWG fetch pipeline cost about a quarter of a streamed
 * text commit's main-thread CPU (#19734).
 *
 * It covers what the client sends: a URL string, header records, a string
 * body, `redirect: 'error'` and a signal. Failures keep fetch's types, so the
 * client classifies them as before: a request that fails rejects with
 * `TypeError('fetch failed')`, a body that fails mid-stream errors with
 * `TypeError('terminated')`, and an abort surfaces the signal's reason.
 */
export const managedSessionStoreFetch: typeof fetch = async (input, init) => {
  const signal = init?.signal ?? undefined;
  let response: Dispatcher.ResponseData;
  try {
    response = await request(String(input), {
      method: (init?.method ?? 'GET') as Dispatcher.HttpMethod,
      // The Store client passes header records and string bodies.
      headers: init?.headers as Record<string, string> | undefined,
      body: init?.body as string | undefined,
      signal,
    });
  } catch (cause) {
    if (signal?.aborted) throw signal.reason;
    throw new TypeError('fetch failed', { cause });
  }
  // A body nobody reads, or one dropped here, must not crash the process
  // when its socket fails; a reader still sees the error through the
  // iterator.
  response.body.on('error', () => {});
  const status = response.statusCode;
  if (REDIRECT_STATUSES.has(status)) {
    response.body.destroy();
    throw new TypeError('fetch failed', {
      cause: new Error('unexpected redirect'),
    });
  }
  const headers: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.push([name, item]);
    } else if (value !== undefined) {
      headers.push([name, value]);
    }
  }
  if (NULL_BODY_STATUSES.has(status)) {
    response.body.destroy();
    return new Response(null, { status, headers });
  }
  return new Response(webBody(response.body, signal), { status, headers });
};

function webBody(
  body: Readable,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  const chunks = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value as Uint8Array);
      } catch (cause) {
        controller.error(
          signal?.aborted
            ? signal.reason
            : new TypeError('terminated', { cause }),
        );
      }
    },
    cancel() {
      body.destroy();
    },
  });
}
