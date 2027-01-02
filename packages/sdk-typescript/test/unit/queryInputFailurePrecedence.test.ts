/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { Query } from '../../src/query/Query.js';
import { Stream } from '../../src/utils/Stream.js';
import type { SDKUserMessage } from '../../src/types/protocol.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const userMessage: SDKUserMessage = {
  type: 'user',
  session_id: 's-1',
  parent_tool_use_id: null,
  message: { role: 'user', content: 'hello' },
};

class Transport {
  isReady = true;
  exitError: Error | null = null;
  messages = new Stream<unknown>();
  failure: Error | null = null;
  write(line: string) {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      this.messages.enqueue({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: {},
        },
      });
    } else if (this.failure) throw this.failure;
  }
  async *readMessages() {
    yield* this.messages;
  }
  async close() {
    this.messages.done();
  }
  async waitForExit() {}
  endInput() {}
}

describe('input failure precedence after asynchronous transport teardown', () => {
  it('keeps the consumer open until an in-flight close finishes', async () => {
    const transport = new Transport();
    let finishClose!: () => void;
    const closingGate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    transport.close = async () => {
      await closingGate;
      transport.messages.done();
    };
    const q = new Query(transport, { timeout: { streamClose: 5 } });
    await q.initialized;
    const prompts = new Stream<SDKUserMessage>();
    const streaming = q.streamInput(prompts).catch((error: unknown) => error);
    await tick();
    const consumer = q.next().catch((error: unknown) => error);
    const closing = q.close();
    try {
      const writeError = new Error('write failed during close');
      transport.failure = writeError;
      prompts.enqueue(userMessage);
      expect(await streaming).toBe(writeError);
      expect(await Promise.race([consumer, tick()])).toBeUndefined();
    } finally {
      finishClose();
      await closing;
    }
    expect(await consumer).toMatchObject({ done: true });
  });

  it.each([
    {
      reason: { message: 'provider unavailable' },
      message: 'provider unavailable',
    },
    { reason: { status: 503 }, message: 'Prompt input failed' },
    { reason: Object.create(null), message: 'Prompt input failed' },
    {
      reason: Object.defineProperty({}, 'message', {
        get() {
          throw new Error('unreadable');
        },
      }),
      message: 'Prompt input failed',
    },
  ])(
    'keeps the original cause for a non-Error prompt failure: $message',
    async ({ reason, message }) => {
      const transport = new Transport();
      const q = new Query(transport, {});
      await q.initialized;
      async function* prompts() {
        yield userMessage;
        throw reason;
      }
      const observed = q.next().catch((error: unknown) => error);
      await expect(q.streamInput(prompts())).rejects.toBe(reason);
      const failure = await Promise.race([observed, tick()]);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(message);
      expect((failure as Error).cause).toBe(reason);
      await q.close();
    },
  );

  it('preserves init abort for a lazy consumer', async () => {
    const transport = new Transport();
    transport.write = () => {};
    const abortController = new AbortController();
    const q = new Query(transport, { abortController });
    const streaming = q.streamInput(new Stream<SDKUserMessage>());
    await tick();
    abortController.abort();
    await streaming;
    await expect(q.next()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('settles the iterator when transport shutdown rejects', async () => {
    const transport = new Transport();
    const failure = new Error('transport teardown failed');
    transport.close = async () => {
      throw failure;
    };
    const q = new Query(transport, {});
    await q.initialized;
    const consumer = q.next();
    await expect(q.close()).rejects.toBe(failure);
    await expect(consumer).resolves.toMatchObject({ done: true });
    transport.messages.done();
  });

  it('delivers abort while transport shutdown is pending', async () => {
    const transport = new Transport();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    transport.close = () => gate;
    const abortController = new AbortController();
    const q = new Query(transport, { abortController });
    await q.initialized;
    const consumer = q.next().catch((error: unknown) => error);
    const closing = q.close();
    try {
      abortController.abort();
      expect(await Promise.race([consumer, tick()])).toMatchObject({
        name: 'AbortError',
      });
    } finally {
      release();
      await closing;
      transport.messages.done();
    }
  });

  it.each([
    'fresh-error',
    'transport-error',
    'exit-only',
    'earlier-error',
    'transport-done',
    'closed',
  ] as const)('%s preserves the first terminal state', async (kind) => {
    const transport = new Transport();
    const q = new Query(transport, { timeout: { streamClose: 5 } });
    await q.initialized;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* prompts() {
      await ready;
      yield userMessage;
    }
    const streaming = q.streamInput(prompts()).catch((error: unknown) => error);
    await tick();
    const writeError = new Error('Transport not ready for writing');
    const exitError = new Error('CLI process exited with code 1: boom');
    const earlierError = new Error('Message stream failed first');
    if (kind === 'transport-error' || kind === 'earlier-error') {
      transport.exitError = exitError;
      transport.messages.error(
        kind === 'earlier-error' ? earlierError : exitError,
      );
      await tick();
    } else if (kind === 'exit-only') {
      transport.exitError = exitError;
    } else if (kind === 'transport-done') {
      transport.messages.done();
      await tick();
    } else if (kind === 'closed') await q.close();
    transport.failure = writeError;
    release();
    try {
      expect(await streaming).toBe(writeError);
      if (kind === 'closed' || kind === 'transport-done')
        await expect(q.next()).resolves.toMatchObject({ done: true });
      else
        await expect(q.next()).rejects.toBe(
          kind === 'earlier-error'
            ? earlierError
            : kind === 'transport-error' || kind === 'exit-only'
              ? exitError
              : writeError,
        );
    } finally {
      await q.close();
    }
  });
});
