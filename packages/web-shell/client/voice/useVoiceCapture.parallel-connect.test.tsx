/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  listener: undefined as (() => void) | undefined,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    assertAvailable: () => {
      if (!availabilityMock.available) throw new Error('unavailable');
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

import type { UseVoiceCaptureReturn } from './useVoiceCapture';
import {
  MockAudioContext,
  MockWebSocket,
  cleanupVoiceTestHost,
  createVoiceTestHost,
  deferGetUserMedia,
  mountVoiceTestHost,
  onError,
  onFinal,
  resetVoiceCaptureTestHarness,
  stallAudioResume,
  track,
} from './useVoiceCapture.test-helpers';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let capture: UseVoiceCaptureReturn | undefined;

const TestHost = createVoiceTestHost(
  () => ({
    baseUrl: 'http://127.0.0.1:1234',
    ownerKey: 'workspace-a:session-a',
    streamPath: 'voice/stream',
  }),
  (next) => {
    capture = next;
  },
);

async function renderHookHost() {
  await mountVoiceTestHost(TestHost);
  if (!capture) throw new Error('hook did not render');
  return capture;
}

beforeEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.listener = undefined;
  capture = undefined;
  resetVoiceCaptureTestHarness();
});

afterEach(async () => {
  await cleanupVoiceTestHost();
  vi.useRealTimers();
});

describe('useVoiceCapture parallel connect', () => {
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

  it('defers start until getUserMedia resolves when ws is already open', async () => {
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
    expect(ws.sent).toEqual([]);
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(ws.sent).toEqual([JSON.stringify({ type: 'start' })]);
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
    expect(ws.sent).toEqual([]);
    expect(capture?.status).toBe('connecting');

    act(() => {
      result.releaseHold();
    });
    expect(capture?.status).toBe('idle');
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toEqual([JSON.stringify({ type: 'abort' })]);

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
    expect(ws.sent).toEqual([]);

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
    expect(ws2.sent).toEqual([JSON.stringify({ type: 'abort' })]);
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

  it('releases an acquired microphone and still times out when stop runs during stalled audio startup', async () => {
    vi.useFakeTimers();
    const close = stallAudioResume();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('connecting');
    expect(ws.sent).toEqual([]);

    await act(async () => {
      result.stop();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
  });

  it('keeps the start timeout armed when stop runs before microphone access resolves', async () => {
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
      result.stop();
    });
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toEqual([]);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('fails pre-audio when the server sends an error before microphone access resolves', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    const context = MockAudioContext.latest;

    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          message: 'No voice model is configured.',
        }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith('No voice model is configured.');
    expect(ws.readyState).toBe(3);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(MockAudioContext.latestProcessor).toBeUndefined();
    expect(context?.close).toHaveBeenCalledOnce();
  });

  it('finishes pre-audio when the server sends a final before microphone access resolves', async () => {
    const mic = deferGetUserMedia();
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'final', text: 'early final' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('idle');
    expect(onFinal).toHaveBeenCalledWith('early final');
    expect(ws.readyState).toBe(3);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(MockAudioContext.latestProcessor).toBeUndefined();
  });

  it('stops and flushes buffered PCM when releaseHold runs after audio is ready but before the socket opens', async () => {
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
    });
    expect(ws.sent).toEqual([]);

    act(() => {
      result.releaseHold();
    });
    expect(capture?.status).toBe('connecting');
    expect(track.stop).toHaveBeenCalledOnce();

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('transcribing');
    expect(ws.sent).toHaveLength(3);
    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(Array.from(new Int16Array(ws.sent[1] as ArrayBuffer))).toEqual([
      16383, -16384,
    ]);
    expect(ws.sent[2]).toBe(JSON.stringify({ type: 'stop' }));
  });

  it('fails and tears down when sending start throws', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    const context = MockAudioContext.latest;
    ws.send = vi.fn(() => {
      throw new Error('socket closing');
    });

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith(
      'Failed to start voice transcription.',
    );
    expect(ws.readyState).toBe(3);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context?.close).toHaveBeenCalledOnce();
  });

  it('fails and tears down when sending buffered PCM throws', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    const context = MockAudioContext.latest;
    ws.readyState = 0;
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
    let calls = 0;
    ws.send = vi.fn((data: unknown) => {
      calls += 1;
      if (calls === 2) throw new Error('socket closing');
      ws.sent.push(data);
    });
    ws.readyState = MockWebSocket.OPEN;

    await act(async () => {
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([JSON.stringify({ type: 'start' })]);
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith(
      'Failed to start voice transcription.',
    );
    expect(ws.readyState).toBe(3);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context?.close).toHaveBeenCalledOnce();
  });

  it('keeps the start timeout armed when ready arrives before audio is ready', async () => {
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
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(ws.readyState).toBe(3);

    await act(async () => {
      mic.resolve({ getTracks: () => [track] });
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('does not rebuild audio after stop tears down a pending audio startup', async () => {
    vi.useFakeTimers();
    let resolveResume: () => void = () => undefined;
    const resume = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve;
        }),
    );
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
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');
    expect(resume).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
    await act(async () => {
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([]);

    act(() => {
      result.stop();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      resolveResume();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capture?.status).toBe('connecting');
    expect(MockAudioContext.latestProcessor).toBeUndefined();
    expect(ws.sent).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(ws.readyState).toBe(3);
  });

  it('does not rebuild audio after stop tears down a pending post-mic resume', async () => {
    vi.useFakeTimers();
    let resolveResume: () => void = () => undefined;
    const resume = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve;
        }),
    );
    const getUserMedia = vi.fn(async () => {
      const context = MockAudioContext.latest!;
      context.state = 'interrupted';
      context.resume = resume;
      return { getTracks: () => [track] };
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    const result = await renderHookHost();
    act(() => {
      result.start();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');
    expect(resume).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
    await act(async () => {
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([]);

    act(() => {
      result.stop();
    });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      resolveResume();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(capture?.status).toBe('connecting');
    expect(MockAudioContext.latestProcessor).toBeUndefined();
    expect(ws.sent).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(ws.readyState).toBe(3);
  });
});
