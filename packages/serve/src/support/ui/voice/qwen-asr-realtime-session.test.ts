/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveQwenRealtimeUrl,
  openQwenAsrRealtimeStream,
} from './qwen-asr-realtime-session.js';

class FakeSocket {
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly handlers = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  on(event: string, cb: (...args: unknown[]) => void): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(cb);
    this.handlers.set(event, handlers);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(...args);
    }
  }
}

function parseSent(socket: FakeSocket, index: number): Record<string, unknown> {
  return JSON.parse(String(socket.sent[index]));
}

describe('qwen-asr-realtime-session', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('derives the Qwen realtime endpoint from the provider host', () => {
    expect(
      deriveQwenRealtimeUrl(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'qwen3-asr-flash-realtime',
      ),
    ).toBe(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(
      deriveQwenRealtimeUrl(
        'http://localhost:8080/dashscope/v1',
        'qwen3-asr-flash-realtime',
      ),
    ).toBe(
      'ws://localhost:8080/dashscope/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
  });

  it('aborts an upstream connection while it is opening', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      {
        createWebSocket: () => socket,
        abortSignal: controller.signal,
      },
    );

    controller.abort();

    await expect(sessionPromise).rejects.toThrow(
      'Voice stream opening was aborted.',
    );
    expect(socket.readyState).toBe(3);
  });

  it('aborts an established upstream connection', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      {
        createWebSocket: () => socket,
        abortSignal: controller.signal,
      },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    controller.abort();

    expect(socket.readyState).toBe(3);
    await expect(session.finish()).rejects.toThrow(
      'Voice stream opening was aborted.',
    );
  });

  it('streams PCM chunks as base64 events and resolves the completed transcript', async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const controller = new AbortController();
    const removeAbortListener = vi.spyOn(
      controller.signal,
      'removeEventListener',
    );
    const interim = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        apiKey: 'sk-test',
        model: 'qwen3-asr-flash-realtime',
        language: 'zh',
        keytermsContext: 'grep regex OAuth',
      },
      { onInterim: interim },
      { createWebSocket, abortSignal: controller.signal },
    );

    expect(createWebSocket).toHaveBeenCalledWith(
      'wss://dashscope.example/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
      { headers: { Authorization: 'Bearer sk-test' } },
    );

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.created', event_id: 'created' }),
      false,
    );
    expect(parseSent(socket, 0)).toMatchObject({
      type: 'session.update',
      session: {
        input_audio_format: 'pcm',
        sample_rate: 16000,
        input_audio_transcription: {
          language: 'zh',
          corpus_text: 'grep regex OAuth',
        },
        turn_detection: null,
      },
    });

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    session.pushAudio(new Uint8Array([1, 2, 3]));
    expect(parseSent(socket, 1)).toMatchObject({
      type: 'input_audio_buffer.append',
      audio: 'AQID',
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.text',
        text: 'hello',
        stash: ' world',
      }),
      false,
    );
    expect(interim).toHaveBeenCalledWith('hello world');

    const transcriptPromise = session.finish();
    expect(parseSent(socket, 2)).toMatchObject({
      type: 'input_audio_buffer.commit',
    });
    expect(parseSent(socket, 3)).toMatchObject({
      type: 'session.finish',
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'hello world',
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(transcriptPromise).resolves.toBe('hello world');
    expect(removeAbortListener).toHaveBeenCalledWith(
      'abort',
      expect.any(Function),
    );
  });

  it('drops realtime audio chunks when the socket buffer is backed up', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.bufferedAmount = 1024 * 1024 + 1;
    session.pushAudio(new Uint8Array([1, 2, 3]));

    expect(socket.sent).toEqual([]);
  });

  it('resumes sending after realtime socket backpressure clears', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.bufferedAmount = 1024 * 1024 + 1;
    session.pushAudio(new Uint8Array([1, 2, 3]));
    socket.bufferedAmount = 0;
    session.pushAudio(new Uint8Array([4, 5, 6]));

    expect(socket.sent).toHaveLength(1);
    expect(parseSent(socket, 0)).toMatchObject({
      type: 'input_audio_buffer.append',
      audio: 'BAUG',
    });
  });

  it('rejects when the server finishes before the session is ready', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(sessionPromise).rejects.toThrow(
      'Qwen ASR realtime session finished before it was ready.',
    );
    expect(socket.readyState).toBe(3);
  });

  it('rejects finish when the server never sends session.finished', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    const transcriptPromise = session.finish();
    void transcriptPromise.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(transcriptPromise).rejects.toThrow(
      'Qwen ASR realtime finish timed out.',
    );
    expect(socket.readyState).toBe(3);
  });

  it('resolves finish when the server already finished the session', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'server finished first',
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(session.finish()).resolves.toBe('server finished first');
  });

  it('reports the usage of a completed transcription with its model', async () => {
    const socket = new FakeSocket();
    const onUsage = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      { onUsage },
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'no usage here',
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Hello. This is a short voice test.',
        usage: {
          duration: 2,
          total_tokens: 60,
          input_tokens: 44,
          output_tokens: 16,
          input_tokens_details: { text_tokens: 3, audio_tokens: 41 },
          output_tokens_details: { text_tokens: 16 },
        },
      }),
      false,
    );

    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith(
      { inputTokens: 44, outputTokens: 16, cachedTokens: 0, totalTokens: 60 },
      'qwen3-asr-flash-realtime',
    );
  });

  it('preserves transcription failures that arrive before finish', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'server failed' },
      }),
      false,
    );

    await expect(session.finish()).rejects.toThrow('server failed');
  });

  it('notifies transcription failures that arrive while recording', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      { onError },
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'server failed while recording' },
      }),
      false,
    );

    expect(onError).toHaveBeenCalledWith(
      new Error('server failed while recording'),
    );
    expect(socket.readyState).toBe(3);
    await expect(session.finish()).rejects.toThrow(
      'server failed while recording',
    );
  });

  it('notifies and rejects finish when the realtime socket closed before finish', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      { onError },
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit('close');

    expect(onError).toHaveBeenCalledWith(
      new Error(
        'Qwen ASR realtime connection closed unexpectedly. Transcript may be incomplete.',
      ),
    );
    await expect(session.finish()).rejects.toThrow(
      'Qwen ASR realtime connection closed unexpectedly.',
    );
  });

  it('rejects committed transcript when the socket closes before session.finished', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'hello world',
      }),
      false,
    );

    const transcriptPromise = session.finish();
    socket.emit('close');

    await expect(transcriptPromise).rejects.toThrow(
      'Qwen ASR realtime connection closed unexpectedly.',
    );
  });

  it('sanitizes and caps realtime server error messages', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    const transcriptPromise = session.finish();
    const longMessage = `bad\x1b[8mhidden\x1b[0m ${'x'.repeat(300)}`;
    socket.emit(
      'message',
      JSON.stringify({
        type: 'error',
        error: { message: longMessage },
      }),
      false,
    );

    await expect(transcriptPromise).rejects.toThrow(
      'bad\\u001b[8mhidden\\u001b[0m',
    );
    await expect(transcriptPromise).rejects.not.toThrow('x'.repeat(220));
  });
});
