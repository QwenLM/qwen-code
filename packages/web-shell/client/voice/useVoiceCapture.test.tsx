/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import * as React from 'react';
import { I18nProvider } from '../i18n';
import { DaemonUnavailableError } from '../daemon/availability';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  listener: undefined as (() => void) | undefined,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    assertAvailable: () => {
      if (!availabilityMock.available) throw new DaemonUnavailableError();
    },
    check: vi.fn(async () => {}),
    subscribe: (listener: () => void) => {
      availabilityMock.listener = listener;
      return () => {
        availabilityMock.listener = undefined;
      };
    },
  },
}));
vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));

import { useVoiceCapture, type UseVoiceCaptureReturn } from './useVoiceCapture';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class MockWebSocket {
  static readonly OPEN = 1;
  static latest: MockWebSocket | undefined;

  readonly OPEN = 1;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: unknown[] = [];

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    MockWebSocket.latest = this;
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

function node() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

class MockAudioContext {
  static latest: MockAudioContext | undefined;
  static latestProcessor:
    | (ReturnType<typeof node> & {
        onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
      })
    | undefined;

  state = 'running';
  sampleRate = 16_000;
  readonly destination = {};
  createMediaStreamSource = vi.fn(() => node());
  createScriptProcessor = vi.fn(() => {
    const processor = { ...node(), onaudioprocess: null };
    MockAudioContext.latestProcessor = processor;
    return processor;
  });
  createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }));
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = 'closed';
  });

  constructor() {
    MockAudioContext.latest = this;
  }
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let capture: UseVoiceCaptureReturn | undefined;
const onFinal = vi.fn();
const onError = vi.fn();
const onUnexpectedClose = vi.fn();
const track = { stop: vi.fn() };
let baseUrl = 'http://127.0.0.1:1234';
let token: string | undefined;
let ownerKey = 'workspace-a:session-a';
let streamPath = 'voice/stream';
let sessionId: string | undefined;

/** Decode a `qwen-bearer.<base64url>` subprotocol back to the raw token. */
function decodeBearerSubprotocol(proto: string): string {
  const b64 = proto
    .slice('qwen-bearer.'.length)
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function TestHost() {
  capture = useVoiceCapture({
    baseUrl,
    token,
    target: { ownerKey, streamPath },
    sessionId,
    onFinal,
    onError,
    onUnexpectedClose,
  });
  return null;
}

async function renderHookHost() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      React.createElement(
        I18nProvider,
        { language: 'zh-CN' },
        React.createElement(TestHost),
      ),
    );
  });
  if (!capture) throw new Error('hook did not render');
  return capture;
}

beforeEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.listener = undefined;
  capture = undefined;
  onFinal.mockReset();
  onError.mockReset();
  onUnexpectedClose.mockReset();
  track.stop.mockReset();
  baseUrl = 'http://127.0.0.1:1234';
  token = undefined;
  ownerKey = 'workspace-a:session-a';
  streamPath = 'voice/stream';
  sessionId = undefined;
  MockWebSocket.latest = undefined;
  MockAudioContext.latest = undefined;
  MockAudioContext.latestProcessor = undefined;
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    configurable: true,
  });
  Object.defineProperty(window, 'AudioContext', {
    value: MockAudioContext,
    configurable: true,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [track],
      })),
    },
    configurable: true,
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('useVoiceCapture', () => {
  it('blocks capture while unavailable and ends an active microphone without restarting on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    const result = await renderHookHost();
    await act(async () => result.start());
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(MockWebSocket.latest).toBeUndefined();
    expect(capture!.errorMessage).toBe('Cannot reach the service.');
    availabilityMock.available = true;
    await act(async () => capture!.start());
    const ws = MockWebSocket.latest;
    expect(ws).toBeDefined();
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(track.stop).toHaveBeenCalled();
    expect(capture!.status).toBe('error');
    expect(capture!.errorMessage).toBe('Cannot reach the service.');
    await act(async () => {
      availabilityMock.available = true;
      availabilityMock.listener?.();
    });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.latest).toBe(ws);
  });

  it('preserves reverse-proxy base paths in the websocket URL', async () => {
    baseUrl = 'https://example.test/qwen/';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.url).toBe(
      'wss://example.test/qwen/voice/stream',
    );
  });

  it('uses a workspace-qualified stream path without double encoding', async () => {
    baseUrl = 'https://example.test/qwen/';
    streamPath = 'workspaces/%2Frepo%2F%E4%BA%8C%20%E6%AC%A1/voice/stream';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.url).toBe(
      'wss://example.test/qwen/workspaces/%2Frepo%2F%E4%BA%8C%20%E6%AC%A1/voice/stream',
    );
  });

  it('carries the bearer token as a Sec-WebSocket-Protocol subprotocol', async () => {
    token = 'secret-token-123';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    const protocols = MockWebSocket.latest?.protocols;
    expect(Array.isArray(protocols)).toBe(true);
    const list = protocols as string[];
    // Non-secret marker first (what the daemon selects), then the bearer token.
    expect(list).toHaveLength(2);
    expect(list[0]).toBe('qwen-ws');
    expect(list[1].startsWith('qwen-bearer.')).toBe(true);
    // Round-trips back to the raw token (what the daemon decodes + hashes).
    expect(decodeBearerSubprotocol(list[1])).toBe('secret-token-123');
  });

  it('offers no subprotocol when no token is configured', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.protocols).toBeUndefined();
  });

  it('resumes audio during the start gesture before mic permission resolves', async () => {
    let resolveStream: (stream: {
      getTracks: () => (typeof track)[];
    }) => void = () => undefined;
    const getUserMedia = vi.fn(
      () =>
        new Promise<{ getTracks: () => (typeof track)[] }>((resolve) => {
          resolveStream = resolve;
        }),
    );
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    const resume = vi.fn(async () => {});
    class SuspendedAudioContext extends MockAudioContext {
      override state = 'suspended';
      override resume = resume;
    }
    Object.defineProperty(window, 'AudioContext', {
      value: SuspendedAudioContext,
      configurable: true,
    });
    const result = await renderHookHost();

    act(() => {
      result.start();
    });

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      resolveStream({ getTracks: () => [track] });
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
  });

  function stallAudioResume() {
    const close = vi.fn(async () => {});
    class StalledAudioContext extends MockAudioContext {
      override state = 'suspended';
      override resume = vi.fn(() => new Promise<void>(() => undefined));
      override close = close;
    }
    Object.defineProperty(window, 'AudioContext', {
      value: StalledAudioContext,
      configurable: true,
    });
    return close;
  }

  it('times out and cleans up when mobile audio resume stalls', async () => {
    vi.useFakeTimers();
    const close = stallAudioResume();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    expect(capture?.status).toBe('connecting');
    expect(ws).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(ws?.readyState).toBe(3);
  });

  it('uses server error frame messages', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          message: 'No voice model is configured.',
        }),
      } as MessageEvent);
    });

    expect(onError).toHaveBeenCalledWith('No voice model is configured.');
    expect(capture?.status).toBe('error');
  });

  it('releases the microphone if the hold ends during audio startup', async () => {
    const close = stallAudioResume();
    const result = await renderHookHost();
    await act(async () => result.start());
    const ws = MockWebSocket.latest;
    expect(ws).toBeDefined();
    expect(capture?.status).toBe('connecting');
    expect(track.stop).not.toHaveBeenCalled();
    act(() => result.releaseHold());
    expect(track.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('idle');
    expect(ws?.readyState).toBe(3);
    expect(ws?.sent).not.toContain(JSON.stringify({ type: 'stop' }));
  });

  it('keeps a microphone failure visible when the held field is released', async () => {
    const result = await renderHookHost();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException('Denied', 'NotAllowedError'),
    );
    await act(async () => {
      result.start();
    });
    expect(capture?.status).toBe('error');
    act(() => result.releaseHold());
    expect(capture?.status).toBe('error');
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('delivers final transcripts and returns to idle', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'final',
          text: 'hello from voice',
        }),
      } as MessageEvent);
    });

    expect(onFinal).toHaveBeenCalledWith('hello from voice');
    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('idle');
  });

  it('fails instead of staying transcribing when the socket closes early', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    await act(async () => {
      result.stop();
    });
    expect(capture?.status).toBe('transcribing');

    await act(async () => {
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    });

    expect(onError).toHaveBeenCalledWith(
      'Voice connection closed (code=1006, reason=none).',
    );
    expect(capture?.status).toBe('error');
  });

  it('cleans up when the unexpected-close callback throws', async () => {
    onUnexpectedClose.mockImplementation(() => {
      throw new Error('close callback failed');
    });
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');

    await act(async () => {
      ws.onopen?.();
    });
    await act(async () => {
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    });

    expect(onUnexpectedClose).toHaveBeenCalledWith({
      code: 1006,
      reason: 'none',
    });
    expect(capture?.status).toBe('error');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
  });

  it('flushes buffered audio before a pending stop when the socket opens', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;
    const processor = MockAudioContext.latestProcessor;
    if (!processor?.onaudioprocess) {
      throw new Error('Audio processor was not ready');
    }

    expect(processor.connect).toHaveBeenCalledOnce();
    await act(async () => {
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.5, -0.5]),
        },
      } as AudioProcessingEvent);
      result.stop();
    });
    expect(capture?.status).toBe('connecting');
    expect(processor.onaudioprocess).toBeNull();

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(Array.from(new Int16Array(ws.sent[1] as ArrayBuffer))).toEqual([
      16383, -16384,
    ]);
    expect(ws.sent[2]).toBe(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
  });

  it('fails and stops buffering when pre-open audio exceeds the limit', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const processor = MockAudioContext.latestProcessor;
    if (!ws || !processor?.onaudioprocess) {
      throw new Error('Voice capture was not ready');
    }
    ws.readyState = 0;

    expect(MockAudioContext.latest?.createScriptProcessor).toHaveBeenCalledWith(
      2048,
      1,
      1,
    );
    const event = {
      inputBuffer: {
        getChannelData: () => new Float32Array(2048),
      },
    } as AudioProcessingEvent;
    await act(async () => {
      for (let frame = 0; frame < 469; frame += 1) {
        processor.onaudioprocess?.(event);
      }
    });

    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      'Voice capture buffer limit reached while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(processor.onaudioprocess).toBeNull();
    expect(ws.sent).toEqual([]);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('does not start capturing after release while microphone access is pending', async () => {
    let resolveStream: (stream: {
      getTracks: () => (typeof track)[];
    }) => void = () => undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => (typeof track)[] }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();

    await act(async () => {
      result.start();
      result.stop();
    });
    await act(async () => {
      resolveStream({ getTracks: () => [track] });
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    const processor = MockAudioContext.latestProcessor;
    if (!ws || !processor) throw new Error('Voice capture was not ready');

    expect(processor.connect).not.toHaveBeenCalled();
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
    expect(capture?.status).toBe('transcribing');
  });

  it('clears a pending stop when capture is aborted', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    await act(async () => {
      result.stop();
      result.abort();
    });
    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent).toEqual([]);
    expect(capture?.status).toBe('idle');
  });

  it('names the session in stop so the daemon can record dictation usage', async () => {
    sessionId = 'session-a';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;
    await act(async () => {
      result.stop();
    });
    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop', sessionId: 'session-a' }),
    ]);
  });

  it('clears the start timeout when stop is deferred until connect', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    await act(async () => {
      result.stop();
    });
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('connecting');

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(ws.sent[1]).toBe(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
  });

  it('does not leak a transcription timer when stop is called twice', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      result.stop();
    });
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      result.stop();
    });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('fails when the server sends no response after recording starts', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).toHaveBeenCalledWith(
      'No response from server. Check that the voice model is running.',
    );
    expect(capture?.status).toBe('error');
  });

  it('ignores stale socket callbacks after a new capture starts', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    if (!firstWs?.onmessage) throw new Error('first WebSocket was not ready');
    const staleMessage = firstWs.onmessage;

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'error', message: 'first failed' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');

    await act(async () => {
      capture?.start();
    });
    const secondWs = MockWebSocket.latest;
    if (!secondWs || secondWs === firstWs) {
      throw new Error('second WebSocket was not created');
    }

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'final', text: 'stale transcript' }),
      } as MessageEvent);
    });

    expect(capture?.status).toBe('connecting');
    expect(secondWs.readyState).toBe(MockWebSocket.OPEN);
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('aborts and drops an old final when the owner changes', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    const staleMessage = firstWs?.onmessage;
    if (!firstWs || !staleMessage) throw new Error('socket was not ready');

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });

    expect(firstWs.sent).toContain(JSON.stringify({ type: 'abort' }));
    expect(track.stop).toHaveBeenCalled();
    expect(capture?.status).toBe('idle');

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'final', text: 'wrong owner' }),
      } as MessageEvent);
    });
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('clears an old owner error before the new owner can retry', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    if (!firstWs) throw new Error('socket was not ready');
    await act(async () => {
      firstWs.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'owner A failed' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });

    expect(capture?.status).toBe('idle');
    expect(capture?.errorMessage).toBeUndefined();
  });

  it('stops a pending microphone stream after the owner changes', async () => {
    let resolveStream:
      | ((stream: { getTracks: () => Array<typeof track> }) => void)
      | undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => Array<typeof track> }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    expect(ws).toBeDefined();

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });
    await act(async () => {
      resolveStream?.({ getTracks: () => [track] });
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(ws?.readyState).toBe(3);
    expect(MockWebSocket.latest).toBe(ws);
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('releases an active capture when the hook unmounts', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');
    const staleMessage = ws.onmessage;
    const source = context.createMediaStreamSource.mock.results[0]?.value;
    const processor = context.createScriptProcessor.mock.results[0]?.value;
    const sink = context.createGain.mock.results[0]?.value;

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      root?.unmount();
    });
    root = null;

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(source?.disconnect).toHaveBeenCalledOnce();
    expect(processor?.disconnect).toHaveBeenCalledOnce();
    expect(sink?.disconnect).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
    expect(ws.onmessage).toBeNull();
    expect(ws.onerror).toBeNull();
    expect(ws.onclose).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    staleMessage?.({
      data: JSON.stringify({ type: 'final', text: 'after unmount' }),
    } as MessageEvent);
    expect(onFinal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('stops a microphone stream that resolves after unmount', async () => {
    let resolveStream:
      | ((stream: { getTracks: () => Array<typeof track> }) => void)
      | undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => Array<typeof track> }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');
    await act(async () => {
      root?.unmount();
    });
    root = null;

    await act(async () => {
      resolveStream?.({ getTracks: () => [track] });
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(3);
    expect(MockWebSocket.latest).toBe(ws);
    expect(context.close).toHaveBeenCalledOnce();
    expect(onFinal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  function deferGetUserMedia() {
    let resolve:
      | ((stream: { getTracks: () => Array<typeof track> }) => void)
      | undefined;
    let reject: ((error: unknown) => void) | undefined;
    const getUserMedia = vi.fn(
      () =>
        new Promise<{ getTracks: () => Array<typeof track> }>((res, rej) => {
          resolve = res;
          reject = rej;
        }),
    );
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    return {
      getUserMedia,
      resolve(stream: { getTracks: () => Array<typeof track> }) {
        if (!resolve) throw new Error('getUserMedia was not called');
        resolve(stream);
      },
      reject(error: unknown) {
        if (!reject) throw new Error('getUserMedia was not called');
        reject(error);
      },
    };
  }

  it('opens the WebSocket before getUserMedia resolves and configures 2048-sample frames', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });

    expect(MockWebSocket.latest).toBeDefined();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });

    expect(MockAudioContext.latest?.createScriptProcessor).toHaveBeenCalledWith(
      2048,
      1,
      1,
    );
  });

  it('sends start when ws opens before getUserMedia resolves and enters recording once audio is ready', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([JSON.stringify({ type: 'start' })]);
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('recording');

    const processor = MockAudioContext.latestProcessor;
    if (!processor?.onaudioprocess) {
      throw new Error('Audio processor was not ready');
    }
    await act(async () => {
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.5, -0.5]),
        },
      } as AudioProcessingEvent);
    });
    expect(Array.from(new Int16Array(ws.sent[1] as ArrayBuffer))).toEqual([
      16383, -16384,
    ]);
  });

  it('flushes audio buffered before the socket opens and then streams live frames', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('connecting');

    const processor = MockAudioContext.latestProcessor;
    if (!processor?.onaudioprocess) {
      throw new Error('Audio processor was not ready');
    }
    await act(async () => {
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.5, -0.5]),
        },
      } as AudioProcessingEvent);
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.25, -0.25]),
        },
      } as AudioProcessingEvent);
    });
    expect(ws.sent).toEqual([]);

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    expect(ws.sent).toHaveLength(3);
    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(Array.from(new Int16Array(ws.sent[1] as ArrayBuffer))).toEqual([
      16383, -16384,
    ]);
    expect(Array.from(new Int16Array(ws.sent[2] as ArrayBuffer))).toEqual([
      8191, -8192,
    ]);

    await act(async () => {
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.125, -0.125]),
        },
      } as AudioProcessingEvent);
    });
    expect(ws.sent).toHaveLength(4);
    expect(Array.from(new Int16Array(ws.sent[3] as ArrayBuffer))).toEqual([
      4095, -4096,
    ]);
  });

  it('closes the parallel WebSocket when getUserMedia rejects', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      mic.reject(new DOMException('Denied', 'NotAllowedError'));
      await Promise.resolve();
    });

    expect(capture?.status).toBe('error');
    expect(ws.readyState).toBe(3);
    expect(ws.onopen).toBeNull();
    expect(ws.onclose).toBeNull();
  });

  it('enters error and stops late microphone tracks when ws closes before getUserMedia resolves', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');

    await act(async () => {
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    });
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith(
      'Voice connection closed (code=1006, reason=none).',
    );
    expect(context.close).toHaveBeenCalledOnce();

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(MockAudioContext.latestProcessor).toBeUndefined();
    expect(capture?.status).toBe('error');
  });

  it('aborts instead of stopping when releaseHold runs after ws opens but before getUserMedia resolves', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([JSON.stringify({ type: 'start' })]);
    expect(capture?.status).toBe('connecting');

    act(() => {
      result.releaseHold();
    });
    expect(capture?.status).toBe('idle');
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'abort' }),
    ]);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('idle');
  });

  it('finalizes without connecting audio when stop runs after ws opens but before getUserMedia resolves', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();

    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      result.stop();
    });
    expect(capture?.status).toBe('connecting');
    expect(ws.sent).toEqual([JSON.stringify({ type: 'start' })]);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(MockAudioContext.latestProcessor?.connect).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
    expect(capture?.status).toBe('transcribing');
  });

  it('finalizes with stop when releaseHold runs after recording is active', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');

    await act(async () => {
      result.releaseHold();
    });
    expect(capture?.status).toBe('transcribing');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
  });

  it('does not arm a no-response timer when ready arrives before audio is ready', async () => {
    vi.useFakeTimers();
    const mic = deferGetUserMedia();
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    await act(async () => {
      ws.onopen?.();
    });
    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'ready', streaming: false, model: 'm' }),
      } as MessageEvent);
    });
    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('recording');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('recording');
  });

  it('clears the no-response timer when ready arrives after recording is active', async () => {
    vi.useFakeTimers();
    const mic = deferGetUserMedia();
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('connecting');
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'ready', streaming: false, model: 'm' }),
      } as MessageEvent);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('recording');
  });

  it('aborts a second session releaseHold before audio is ready', async () => {
    const mic1 = deferGetUserMedia();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws1 = MockWebSocket.latest;
    if (!ws1) throw new Error('WebSocket was not created');
    await act(async () => {
      ws1.onopen?.();
      mic1.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('recording');
    await act(async () => {
      ws1.onmessage?.({
        data: JSON.stringify({ type: 'final', text: 'one' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('idle');

    const mic2 = deferGetUserMedia();
    MockWebSocket.latest = undefined;
    await act(async () => {
      result.start();
    });
    const ws2 = MockWebSocket.latest;
    if (!ws2) throw new Error('WebSocket was not created');
    await act(async () => {
      ws2.onopen?.();
    });
    expect(capture?.status).toBe('connecting');
    await act(async () => {
      result.releaseHold();
    });
    expect(capture?.status).toBe('idle');
    expect(ws2.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'abort' }),
    ]);
    expect(mic2.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('does not carry a deferred stop into a new session after abort', async () => {
    deferGetUserMedia();
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    const ws1 = MockWebSocket.latest;
    if (!ws1) throw new Error('WebSocket was not created');
    await act(async () => {
      result.stop();
    });
    expect(capture?.status).toBe('connecting');
    await act(async () => {
      result.abort();
    });
    expect(capture?.status).toBe('idle');

    const mic2 = deferGetUserMedia();
    MockWebSocket.latest = undefined;
    await act(async () => {
      result.start();
    });
    const ws2 = MockWebSocket.latest;
    if (!ws2) throw new Error('WebSocket was not created');
    await act(async () => {
      ws2.onopen?.();
      mic2.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(capture?.status).toBe('recording');
    expect(ws2.sent).toEqual([JSON.stringify({ type: 'start' })]);
  });
});

describe('useVoiceCapture flush', () => {
  async function startRecording(): Promise<MockWebSocket> {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    return ws;
  }

  function deliverFinal(ws: MockWebSocket, text: string): void {
    ws.onmessage?.({
      data: JSON.stringify({ type: 'final', text }),
    } as MessageEvent);
  }

  it('stops the capture and resolves with the final transcript instead of onFinal', async () => {
    const ws = await startRecording();
    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    expect(ws.sent).toContain(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
    let flushed: string | undefined;
    await act(async () => {
      deliverFinal(ws, 'send this dictation');
      flushed = await pending;
    });
    expect(flushed).toBe('send this dictation');
    expect(onFinal).not.toHaveBeenCalled();
    expect(capture?.status).toBe('idle');
  });

  it('resolves empty immediately while idle', async () => {
    await renderHookHost();
    let flushed: string | undefined;
    await act(async () => {
      flushed = await capture!.flush();
    });
    expect(flushed).toBe('');
    expect(MockWebSocket.latest).toBeUndefined();
  });

  it('resolves empty after a failed capture', async () => {
    const ws = await startRecording();
    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'model missing' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');
    let flushed: string | undefined;
    await act(async () => {
      flushed = await capture!.flush();
    });
    expect(flushed).toBe('');
  });

  it('finalizes a capture that is still connecting when the socket opens', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    expect(capture?.status).toBe('connecting');
    await act(async () => {
      ws.readyState = MockWebSocket.OPEN;
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
    expect(capture?.status).toBe('transcribing');
    let flushed: string | undefined;
    await act(async () => {
      deliverFinal(ws, 'connected then sent');
      flushed = await pending;
    });
    expect(flushed).toBe('connected then sent');
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('waits for an already transcribing capture without sending stop twice', async () => {
    const ws = await startRecording();
    await act(async () => {
      capture!.stop();
    });
    expect(capture?.status).toBe('transcribing');
    const stopFrames = ws.sent.filter(
      (frame) => frame === JSON.stringify({ type: 'stop' }),
    );
    expect(stopFrames).toHaveLength(1);

    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      deliverFinal(ws, 'already finalizing');
      await pending;
    });
    expect(flushed).toBe('already finalizing');
    expect(
      ws.sent.filter((frame) => frame === JSON.stringify({ type: 'stop' })),
    ).toHaveLength(1);
  });

  it('resolves empty when the server reports an error mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      ws.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'transcribe failed' }),
      } as MessageEvent);
      await pending;
    });
    expect(flushed).toBe('');
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith('transcribe failed');
  });

  it('resolves empty when the socket closes mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
      await pending;
    });
    expect(flushed).toBe('');
    expect(capture?.status).toBe('error');
  });

  it('resolves empty when the owner changes mid-flush', async () => {
    const ws = await startRecording();
    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    await act(async () => {
      ownerKey = 'workspace-b:session-b';
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });
    expect(await pending).toBe('');
    expect(ws.sent).toContain(JSON.stringify({ type: 'abort' }));
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('resolves empty when the hook unmounts mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      root?.unmount();
      root = null;
      await pending;
    });
    expect(flushed).toBe('');
    expect(ws.readyState).toBe(3);
  });

  it('returns the same promise for concurrent flushes', async () => {
    const ws = await startRecording();
    await act(async () => {
      const first = capture!.flush();
      const second = capture!.flush();
      expect(second).toBe(first);
      deliverFinal(ws, 'once');
      expect(await first).toBe('once');
      expect(await second).toBe('once');
    });
    expect(
      ws.sent.filter((frame) => frame === JSON.stringify({ type: 'stop' })),
    ).toHaveLength(1);
  });

  it('surfaces a timeout error and resolves empty when finalization never lands', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
    });
    expect(flushed).toBe('');
    // The stalled send must tell the user why the dictation is missing —
    // a silent abort would drop the words without any feedback.
    expect(capture?.status).toBe('error');
    expect(capture?.errorMessage).toBe('Transcription timed out.');
    expect(onError).toHaveBeenCalledWith('Transcription timed out.');
    expect(vi.getTimerCount()).toBe(0);
  });
});
