/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  batchStreamReads,
  STREAM_READ_WINDOW_MS,
  wrapFetchWithReadBatching,
} from './stream-read-batching.js';

const encoder = new TextEncoder();

function source() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel,
  });
  return {
    stream,
    cancel,
    send: (value: string | Uint8Array) =>
      controller.enqueue(
        typeof value === 'string' ? encoder.encode(value) : value,
      ),
    end: () => controller.close(),
    fail: (error: Error) => controller.error(error),
  };
}

/** Reads to the end in the background, recording what each read returned. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reads: string[] = [];
  const result = { reads, done: false, error: undefined as unknown };
  void (async () => {
    try {
      for await (const bytes of stream)
        reads.push(Buffer.from(bytes).toString());
      result.done = true;
    } catch (error) {
      result.error = error;
    }
  })();
  return result;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

/** Uses up the reads that are handed on at once when a stream opens. */
async function open(input: ReturnType<typeof source>) {
  const output = collect(batchStreamReads(input.stream));
  for (let i = 0; i < 8; i++) {
    input.send(`${i}`);
    await settle();
  }
  expect(output.reads.splice(0)).toEqual([...'01234567']);
  return output;
}

describe('batchStreamReads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it('hands later reads on together once per window', async () => {
    const input = source();
    const output = await open(input);

    for (const text of ['a', 'b', 'c']) {
      input.send(text);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(output.reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(STREAM_READ_WINDOW_MS - 150);
    expect(output.reads).toEqual(['abc']);

    input.send('d');
    await vi.advanceTimersByTimeAsync(STREAM_READ_WINDOW_MS);
    expect(output.reads).toEqual(['abc', 'd']);
  });

  it('shares a wake between streams that are due together', async () => {
    const inputs = [source(), source(), source()];
    const outputs: Array<Awaited<ReturnType<typeof open>>> = [];
    for (const input of inputs) outputs.push(await open(input));
    const reads = () => outputs.map((output) => output.reads);

    inputs[0].send('x');
    inputs[1].send('x');
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    inputs[2].send('x');
    await settle();
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(STREAM_READ_WINDOW_MS - 100);
    expect(reads()).toEqual([['x'], ['x'], []]);
    await vi.advanceTimersByTimeAsync(100);
    expect(reads()).toEqual([['x'], ['x'], ['x']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands a read on at once after a pause as long as the window', async () => {
    const input = source();
    const output = await open(input);

    await vi.advanceTimersByTimeAsync(STREAM_READ_WINDOW_MS);
    input.send('later');
    await settle();
    expect(output.reads).toEqual(['later']);
  });

  it('does not wait for the window when the source ends', async () => {
    const input = source();
    const output = await open(input);

    input.send('tail');
    await settle();
    expect(output.reads).toEqual([]);
    input.end();
    await settle();
    expect(output).toMatchObject({ reads: ['tail'], done: true });
  });

  it('hands on the bytes read before a failure, then fails', async () => {
    const input = source();
    const output = await open(input);

    input.send('tail');
    await settle();
    const error = new Error('cut');
    input.fail(error);
    await settle();
    expect(output).toMatchObject({ reads: ['tail'], done: false, error });
  });

  it('keeps a character split between two reads whole', async () => {
    const input = source();
    const output = await open(input);
    const bytes = encoder.encode('你');

    input.send(bytes.subarray(0, 1));
    await settle();
    input.send(bytes.subarray(1));
    await vi.advanceTimersByTimeAsync(STREAM_READ_WINDOW_MS);
    expect(output.reads).toEqual(['你']);
  });

  it('stops holding bytes at the size limit', async () => {
    const input = source();
    const output = await open(input);

    input.send(new Uint8Array(40 * 1024));
    await settle();
    expect(output.reads).toEqual([]);
    input.send(new Uint8Array(40 * 1024));
    await settle();
    expect(output.reads.map((read) => read.length)).toEqual([80 * 1024]);
  });

  it('cancels the source while a read is waiting', async () => {
    const input = source();
    const reader = batchStreamReads(input.stream).getReader();
    const read = reader.read();
    await settle();

    await reader.cancel('stopped');
    await expect(read).resolves.toMatchObject({ done: true });
    expect(input.cancel).toHaveBeenCalledWith('stopped');
  });
});

describe('wrapFetchWithReadBatching', () => {
  it('wraps an event stream and keeps its status and headers', async () => {
    const original = new Response('data: 1\n\n', {
      status: 201,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-request-id': 'request-1',
      },
    });
    const response = await wrapFetchWithReadBatching(async () => original)(
      'https://example.com',
    );

    expect(response).not.toBe(original);
    expect(response.status).toBe(201);
    expect(response.headers.get('x-request-id')).toBe('request-1');
    await expect(response.text()).resolves.toBe('data: 1\n\n');
  });

  it('returns any other response as it is', async () => {
    const json = Response.json({ ok: true });
    const empty = new Response(null, { status: 204 });
    const wrapped = (response: Response) =>
      wrapFetchWithReadBatching(async () => response)('https://example.com');

    expect(await wrapped(json)).toBe(json);
    expect(await wrapped(empty)).toBe(empty);
  });
});
