/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  listener: undefined as (() => void) | undefined,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    assertAvailable: () => {
      if (!availabilityMock.available) throw new Error('Daemon unavailable');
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

import {
  useLiveBrowserHost,
  type UseLiveBrowserHostResult,
} from './useLiveBrowserHost';

// The capture pipeline itself (video element, canvas, JPEG ladder) is covered
// in screen-share.test.ts; here only what crosses the Host socket matters.
const shareHandle = {
  label: 'Terminal',
  stop: vi.fn(),
  grab: vi.fn(),
};
const canShare = vi.fn(() => true);
const startShare = vi.fn();
vi.mock('./screen-share', () => ({
  canShareScreen: () => canShare(),
  startScreenShare: (onEnded: () => void) => startShare(onEnded),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.OPEN;
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];
  closedWith?: number;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  text(): Array<Record<string, unknown>> {
    return this.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as Record<string, unknown>);
  }

  audio(): ArrayBuffer[] {
    return this.sent.filter(
      (value): value is ArrayBuffer => typeof value !== 'string',
    );
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  receiveAudio(epoch: number, samples: number[]): void {
    const frame = new ArrayBuffer(16 + samples.length * 2);
    const view = new DataView(frame);
    view.setBigUint64(0, BigInt(epoch));
    samples.forEach((sample, i) => view.setInt16(16 + i * 2, sample, true));
    this.onmessage?.({ data: frame } as MessageEvent);
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function node() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

type Processor = ReturnType<typeof node> & {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
};

class MockWorkletNode {
  static instances: MockWorkletNode[] = [];
  static failConstruction = false;
  connect = vi.fn();
  disconnect = vi.fn();
  port: {
    onmessage: ((event: MessageEvent) => void) | null;
    close: ReturnType<typeof vi.fn>;
  } = { onmessage: null, close: vi.fn() };

  constructor(
    readonly context: unknown,
    readonly name: string,
    readonly options: Record<string, unknown>,
  ) {
    if (MockWorkletNode.failConstruction) throw new Error('not registered');
    MockWorkletNode.instances.push(this);
  }

  /** A frame as the audio thread posts it. */
  post(samples: number[], level: number): void {
    const pcm = Int16Array.from(samples).buffer;
    this.port.onmessage?.({ data: { pcm, level } } as MessageEvent);
  }
}

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  /** `undefined`: the browser has no AudioWorklet (the default here). */
  static addModule: ((url: string) => Promise<void>) | undefined;
  static processor: Processor | undefined;
  static sources: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  static initialState: 'running' | 'suspended' = 'running';
  static resumeRejectsOnClose = false;

  state = MockAudioContext.initialState;
  rejectResume: (() => void) | undefined;
  currentTime = 0;
  readonly sampleRate: number;
  readonly destination = {};
  get audioWorklet():
    | { addModule: (url: string) => Promise<void> }
    | undefined {
    return MockAudioContext.addModule
      ? { addModule: MockAudioContext.addModule }
      : undefined;
  }
  createMediaStreamSource = vi.fn(() => node());
  createScriptProcessor = vi.fn((size: number) => {
    const processor = { ...node(), onaudioprocess: null, size };
    MockAudioContext.processor = processor;
    return processor;
  });
  createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }));
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => {
    const samples = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => samples };
  });
  createBufferSource = vi.fn(() => {
    const source = {
      ...node(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null,
      buffer: null,
    };
    MockAudioContext.sources.push(source);
    return source;
  });
  resume = vi.fn(async () => {
    if (!MockAudioContext.resumeRejectsOnClose) return;
    if (this.state === 'closed') {
      throw new DOMException('closed', 'InvalidStateError');
    }
    await new Promise<void>((_resolve, reject) => {
      this.rejectResume = () =>
        reject(new DOMException('closed', 'InvalidStateError'));
    });
  });
  close = vi.fn(async () => {
    this.state = 'closed';
    this.rejectResume?.();
  });

  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 48_000;
    MockAudioContext.instances.push(this);
  }
}

const track = { stop: vi.fn() };
const getUserMedia = vi.fn();
const onStatus = vi.fn();
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let host: UseLiveBrowserHostResult | undefined;
let token: string | undefined;
/** The `onended` the hook handed to the share, i.e. the browser's own stop. */
let shareEnded: (() => void) | undefined;

function TestHost() {
  host = useLiveBrowserHost({
    baseUrl: 'http://127.0.0.1:4170',
    token,
    onStatus,
  });
  return null;
}

async function render(language?: WebShellLanguage): Promise<void> {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    const view = React.createElement(TestHost);
    root?.render(
      language ? <I18nProvider language={language}>{view}</I18nProvider> : view,
    );
  });
}

/** Connect and complete the handshake; returns the socket. */
async function connected(options?: {
  takeover?: boolean;
}): Promise<MockWebSocket> {
  await act(async () => {
    host!.connect(options);
  });
  const ws = MockWebSocket.instances.at(-1)!;
  await act(async () => {
    ws.onopen?.();
    ws.receive({ type: 'host.welcome', epoch: 0, status: status('idle') });
  });
  return ws;
}

function status(
  state: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { v: 1, available: true, state, shortcut: '', ...extra };
}

function speak(samples: number[] = [0.5, -0.5]): void {
  MockAudioContext.processor!.onaudioprocess?.({
    inputBuffer: { getChannelData: () => Float32Array.from(samples) },
  } as unknown as AudioProcessingEvent);
}

beforeEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.listener = undefined;
  host = undefined;
  token = undefined;
  onStatus.mockReset();
  track.stop.mockReset();
  getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  canShare.mockReset();
  canShare.mockReturnValue(true);
  shareHandle.stop.mockReset();
  shareHandle.grab.mockReset();
  shareHandle.grab.mockResolvedValue({
    image: 'ZmFrZS1qcGVn',
    width: 1920,
    height: 1080,
  });
  startShare.mockReset();
  startShare.mockImplementation((onEnded: () => void) => {
    shareEnded = onEnded;
    return Promise.resolve(shareHandle);
  });
  shareEnded = undefined;
  MockWebSocket.instances = [];
  MockAudioContext.instances = [];
  MockAudioContext.processor = undefined;
  MockAudioContext.sources = [];
  MockAudioContext.addModule = undefined;
  MockAudioContext.initialState = 'running';
  MockAudioContext.resumeRejectsOnClose = false;
  MockWorkletNode.instances = [];
  MockWorkletNode.failConstruction = false;
  Object.defineProperty(globalThis, 'AudioWorkletNode', {
    value: MockWorkletNode,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'AudioContext', {
    value: MockAudioContext,
    configurable: true,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
  });
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  vi.unstubAllGlobals();
  root = null;
  container = null;
});

describe('useLiveBrowserHost', () => {
  it('blocks capture while unavailable and ends an active host without restarting on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    await render();
    await act(async () => host!.connect());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(0);
    availabilityMock.available = true;
    await connected();
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(track.stop).toHaveBeenCalled();
    expect(host!.phase).toBe('error');
    await act(async () => {
      availabilityMock.available = true;
      availabilityMock.listener?.();
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('stops a granted microphone when an outage ends connect mid-handshake', async () => {
    availabilityMock.enabled = true;
    MockAudioContext.initialState = 'suspended';
    MockAudioContext.resumeRejectsOnClose = true;
    let resolveMic!: (stream: MediaStream) => void;
    getUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveMic = resolve;
        }),
    );
    await render();
    act(() => {
      host!.connect();
    });
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(host!.phase).toBe('error');
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;
    await act(async () => {
      resolveMic(stream);
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalled();
  });

  it('takes the lease on /live/web with the reduced browser hello', async () => {
    token = 'secret-token';
    await render();
    const ws = await connected();

    expect(ws.url).toBe('ws://127.0.0.1:4170/live/web');
    expect(ws.protocols).toEqual([
      'qwen-ws',
      expect.stringMatching(/^qwen-bearer\./),
    ]);
    expect(ws.text()[0]).toEqual({
      type: 'host.hello',
      kind: 'browser',
      protocolVersion: 9,
      hostVersion: 'web-shell',
      bundleId: 'com.alibaba.qwen-code.web-shell',
      instanceNonce: expect.any(String),
      permissions: { microphone: 'granted' },
      selfChecks: { audioInput: true, audioOutput: true, screenShare: true },
    });
    expect(host!.phase).toBe('connected');
    expect(onStatus).toHaveBeenCalledWith(status('idle'));
    // 64 ms frames, not dictation's 128 ms.
    expect(
      MockAudioContext.instances[0]!.createScriptProcessor,
    ).toHaveBeenCalledWith(1024, 1, 1);
    expect(MockAudioContext.instances.map((c) => c.sampleRate)).toEqual([
      16_000, 24_000,
    ]);
  });

  it('recovers a playback context interrupted during getUserMedia before host.hello', async () => {
    getUserMedia.mockImplementationOnce(async () => {
      const playback = MockAudioContext.instances[1]!;
      (playback as { state: string }).state = 'interrupted';
      playback.resume.mockImplementationOnce(async () => {
        playback.state = 'running';
      });
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
    });

    await render();
    const ws = await connected();

    expect(MockAudioContext.instances[1]!.resume).toHaveBeenCalledTimes(1);
    expect(ws.text()[0]).toMatchObject({
      type: 'host.hello',
      selfChecks: { audioInput: true, audioOutput: true },
    });
  });

  it('recovers a capture context interrupted during getUserMedia before host.hello', async () => {
    getUserMedia.mockImplementationOnce(async () => {
      const capture = MockAudioContext.instances[0]!;
      (capture as { state: string }).state = 'interrupted';
      capture.resume.mockImplementationOnce(async () => {
        capture.state = 'running';
      });
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
    });

    await render();
    const ws = await connected();

    expect(MockAudioContext.instances[0]!.resume).toHaveBeenCalledTimes(1);
    expect(ws.text()[0]).toMatchObject({
      type: 'host.hello',
      selfChecks: { audioInput: true, audioOutput: true },
    });
  });

  it('does not hang connect when post-mic resume stalls', async () => {
    vi.useFakeTimers();
    try {
      getUserMedia.mockImplementationOnce(async () => {
        const playback = MockAudioContext.instances[1]!;
        (playback as { state: string }).state = 'interrupted';
        playback.resume.mockImplementationOnce(
          () => new Promise<void>(() => undefined),
        );
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream;
      });

      await render();
      act(() => {
        host!.connect();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      const ws = MockWebSocket.instances[0]!;
      expect(ws).toBeDefined();
      await act(async () => {
        ws.onopen?.();
      });
      expect(ws.text()[0]).toMatchObject({
        type: 'host.hello',
        selfChecks: { audioInput: true, audioOutput: false },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not build audio nodes when an outage ends connect during post-mic resume', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = true;
    vi.useFakeTimers();
    try {
      getUserMedia.mockImplementationOnce(async () => {
        const playback = MockAudioContext.instances[1]!;
        (playback as { state: string }).state = 'interrupted';
        playback.resume.mockImplementationOnce(
          () => new Promise<void>(() => undefined),
        );
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream;
      });

      await render();
      act(() => {
        host!.connect();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(MockAudioContext.instances[1]!.resume).toHaveBeenCalledTimes(1);

      await act(async () => {
        availabilityMock.available = false;
        availabilityMock.listener?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });

      expect(host!.phase).toBe('error');
      expect(
        MockAudioContext.instances[0]!.createMediaStreamSource,
      ).not.toHaveBeenCalled();
      expect(MockWebSocket.instances).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('proceeds with audioOutput false when post-mic resume rejects', async () => {
    getUserMedia.mockImplementationOnce(async () => {
      const playback = MockAudioContext.instances[1]!;
      (playback as { state: string }).state = 'interrupted';
      playback.resume.mockImplementationOnce(() =>
        Promise.reject(new DOMException('invalid', 'InvalidStateError')),
      );
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
    });

    await render();
    const ws = await connected();

    expect(MockAudioContext.instances[1]!.resume).toHaveBeenCalledTimes(1);
    expect(ws.text()[0]).toMatchObject({
      type: 'host.hello',
      selfChecks: { audioInput: true, audioOutput: false },
    });
  });

  it('clears the post-mic resume timeout once the context resumes', async () => {
    vi.useFakeTimers();
    try {
      getUserMedia.mockImplementationOnce(async () => {
        const playback = MockAudioContext.instances[1]!;
        (playback as { state: string }).state = 'interrupted';
        playback.resume.mockImplementationOnce(async () => {
          playback.state = 'running';
        });
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream;
      });

      await render();
      act(() => {
        host!.connect();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(MockAudioContext.instances[1]!.resume).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a screen request with one frame from the shared screen', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-1',
        epoch: 0,
        source: 'screen',
      });
    });

    expect(shareHandle.grab).toHaveBeenCalledOnce();
    expect(ws.text().at(-1)).toEqual({
      type: 'host.visual_capture_result',
      requestId: 'req-1',
      success: true,
      source: 'screen',
      image: 'ZmFrZS1qcGVn',
      width: 1920,
      height: 1080,
      appName: 'Shared screen',
      windowTitle: 'Terminal',
      accessibilityText: '',
    });
    expect(host!.screenShare.lastLookAt).toBeTypeOf('number');
  });

  it('answers at once when nothing is shared, and says so in the dialog', async () => {
    await render();
    const ws = await connected();

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-2',
        epoch: 0,
        source: 'screen',
      });
    });

    // A silent drop would leave the daemon waiting out its Appshot timeout
    // while the model has nothing to tell the user.
    expect(ws.text().at(-1)).toEqual({
      type: 'host.visual_capture_result',
      requestId: 'req-2',
      success: false,
      error: 'The user is not sharing a screen.',
    });
    expect(host!.screenShare.requestedWhileIdle).toBe(true);
    expect(host!.screenShare.lastLookAt).toBeUndefined();
  });

  it('refuses to read the screen for a call that has moved on', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-stale',
        epoch: 7,
        source: 'screen',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-stale',
      success: false,
    });
    // The daemon would discard the result anyway, but only after the frame
    // had left the machine.
    expect(shareHandle.grab).not.toHaveBeenCalled();
  });

  it('refuses a source it cannot be', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-3',
        epoch: 0,
        source: 'camera',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-3',
      success: false,
      error: 'This Host can only share a screen.',
    });
    expect(shareHandle.grab).not.toHaveBeenCalled();
  });

  it('reports a capture that failed instead of going quiet', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });
    shareHandle.grab.mockRejectedValue(
      new Error('The screen was too detailed to send.'),
    );

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-4',
        epoch: 0,
        source: 'screen',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-4',
      success: false,
      error: 'The screen was too detailed to send.',
    });
  });

  it.each(['stop', 'replace', 'epoch'])(
    'does not upload an old capture after %s',
    async (change) => {
      await render();
      const ws = await connected();
      await act(async () => {
        await host!.startSharingScreen();
      });
      let resolve!: (frame: {
        image: string;
        width: number;
        height: number;
      }) => void;
      shareHandle.grab.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await act(async () => {
        ws.receive({
          type: 'host.capture_visual',
          requestId: 'stale',
          source: 'screen',
          epoch: 0,
        });
        if (change === 'stop') host!.stopSharingScreen();
        else if (change === 'replace') await host!.startSharingScreen();
        else
          ws.receive({
            type: 'host.state',
            epoch: 1,
            status: status('listening'),
          });
        resolve({ image: 'old-image', width: 1, height: 1 });
      });
      expect(
        ws.text().find((message) => message['requestId'] === 'stale'),
      ).toMatchObject({ success: false });
      expect(
        ws.text().some((message) => message['image'] === 'old-image'),
      ).toBe(false);
    },
  );

  it('follows the browser\u2019s own stop-sharing control', async () => {
    await render();
    await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });
    expect(host!.screenShare.sharing).toBe(true);

    await act(async () => {
      shareEnded?.();
    });

    expect(host!.screenShare.sharing).toBe(false);
    expect(host!.screenShare.label).toBeUndefined();
  });

  it('treats a dismissed picker as a choice, not an error', async () => {
    await render();
    await connected();
    startShare.mockRejectedValue(
      new DOMException('Permission denied', 'NotAllowedError'),
    );

    await act(async () => {
      await host!.startSharingScreen();
    });

    expect(host!.screenShare.sharing).toBe(false);
    expect(host!.screenShare.errorMessage).toBeUndefined();
  });

  it('ends the share when the Host connection goes', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.serverClose(4010, 'Qwen Live Host took over.');
    });

    // No page keeps a screen open that nothing can look at.
    expect(shareHandle.stop).toHaveBeenCalled();
    expect(host!.screenShare.sharing).toBe(false);
  });

  it('never offers the share where getDisplayMedia is missing', async () => {
    canShare.mockReturnValue(false);
    await render();
    const ws = await connected();

    expect(host!.screenShare.supported).toBe(false);
    expect(
      (ws.text()[0]['selfChecks'] as Record<string, unknown>)['screenShare'],
    ).toBe(false);
  });

  it('asks for the lease back only when told to take over', async () => {
    await render();
    const ws = await connected({ takeover: true });
    expect(ws.url).toBe('ws://127.0.0.1:4170/live/web?takeover=1');
  });

  it('does not take the lease when the microphone is refused', async () => {
    getUserMedia.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'NotAllowedError' }),
    );
    await render();
    await act(async () => {
      host!.connect();
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(host!.phase).toBe('error');
    expect(host!.closeReason).toBe('microphone');
    expect(host!.errorMessage).toMatch(/Microphone blocked/);
    expect(MockAudioContext.instances.every((c) => c.state === 'closed')).toBe(
      true,
    );
  });

  it.each([
    ['NotAllowedError', /网站.*系统.*重试/],
    ['SecurityError', /网站.*系统.*重试/],
    ['NotFoundError', /连接.*麦克风/],
    ['DevicesNotFoundError', /连接.*麦克风/],
    ['OverconstrainedError', /连接.*麦克风/],
    ['NotReadableError', /关闭.*应用.*重试/],
    ['TrackStartError', /关闭.*应用.*重试/],
    ['AbortError', /音频.*重试.*driver failed/],
  ] as const)('gives Chinese guidance for %s', async (name, guidance) => {
    getUserMedia.mockRejectedValue(new DOMException('driver failed', name));
    await render('zh-CN');
    await act(async () => host!.connect());
    expect(host!.closeReason).toBe('microphone');
    expect(host!.errorMessage).toMatch(guidance);
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('retranslates guidance without requesting or releasing audio on locale changes', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    await render('ja');
    await act(async () => host!.connect());
    expect(host!.errorMessage).toContain('マイク');
    await render('zh-TW');
    expect(host!.errorMessage).toContain('麥克風');
    await render('ru');
    expect(host!.errorMessage).toContain('микрофон');
    await render('ar');
    expect(host!.errorMessage).toContain('الميكروفون');
    expect(getUserMedia).toHaveBeenCalledOnce();
    const ws = await connected();
    await render('en');
    expect(host!.phase).toBe('connected');
    expect(host!.errorMessage).toBeUndefined();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(track.stop).not.toHaveBeenCalled();
    expect(ws.closedWith).toBeUndefined();
  });

  it.each([
    [false, /HTTPS.*localhost.*127\.0\.0\.1/],
    [true, /不支持.*浏览器/],
  ] as const)('explains missing API (secure: %s)', async (secure, hint) => {
    vi.stubGlobal('isSecureContext', secure);
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
    await render('zh-CN');
    await act(async () => host!.connect());
    expect(host!.errorMessage).toMatch(hint);
    expect(MockAudioContext.instances).toHaveLength(0);
  });

  it('preserves the actual and required audio rates in the guidance', async () => {
    class WrongRateContext extends MockAudioContext {
      override readonly sampleRate = 48_000;
    }
    vi.stubGlobal('AudioContext', WrongRateContext);
    await render('zh-CN');
    await act(async () => host!.connect());
    expect(host!.errorMessage).toMatch(/采样率.*48000 Hz.*16000 Hz.*浏览器/);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('keeps the audio initialization diagnostic with a local recovery step', async () => {
    vi.stubGlobal('AudioContext', function () {
      throw new Error('audio backend failed');
    });
    await render('zh-CN');
    await act(async () => host!.connect());
    expect(host!.errorMessage).toMatch(/音频.*重试.*audio backend failed/);
  });

  it('answers the daemon heartbeat', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.ping', pingId: 'ping-7' });
    });
    expect(ws.text().at(-1)).toEqual({ type: 'host.pong', pingId: 'ping-7' });
  });

  it('streams the microphone only once the call can accept audio', async () => {
    await render();
    const ws = await connected();

    // `starting`: the daemon fails a call that gets audio before its
    // realtime session is open.
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 4, status: status('starting') });
    });
    speak();
    expect(ws.audio()).toHaveLength(0);

    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 4, status: status('listening') });
    });
    speak([1, -1]);
    const [frame] = ws.audio();
    const view = new DataView(frame!);
    expect(Number(view.getBigUint64(0))).toBe(4);
    expect(view.getInt16(8, true)).toBe(0x7fff);
    expect(view.getInt16(10, true)).toBe(-0x8000);

    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 4,
        status: status('listening', { inputMuted: true }),
      });
    });
    speak();
    expect(ws.audio()).toHaveLength(1);
  });

  it('blocks input and clears playback before mute confirmation, including stale pushes', async () => {
    await render();
    const ws = await connected();
    const push = (muted: boolean) =>
      ws.receive({
        type: 'host.state',
        epoch: 1,
        status: status('speaking', { inputMuted: muted, outputMuted: muted }),
      });
    act(() => push(false));
    speak();
    ws.receiveAudio(1, [1]);
    expect(ws.audio()).toHaveLength(1);
    expect(MockAudioContext.sources).toHaveLength(1);

    act(() => {
      host!.muteLocally({ inputMuted: true, outputMuted: true });
    });
    expect(MockAudioContext.sources[0]?.stop).toHaveBeenCalledOnce();
    // Old mute/unmute frames from a previous toggle can arrive after the
    // latest HTTP request was sent, in order but on a different transport.
    for (const muted of [false, true, false, true]) {
      act(() => push(muted));
      speak();
      ws.receiveAudio(1, [1]);
      expect(ws.audio()).toHaveLength(1);
      expect(MockAudioContext.sources).toHaveLength(1);
      expect(host!.inputLevel.current.level).toBe(0);
    }
    let confirm!: NonNullable<
      ReturnType<UseLiveBrowserHostResult['muteLocally']>
    >;
    act(() => {
      confirm = host!.muteLocally({ inputMuted: false, outputMuted: false })!;
      push(false);
    });
    speak();
    expect(ws.audio()).toHaveLength(1);
    act(() =>
      confirm({
        v: 1,
        state: 'speaking',
        available: true,
        shortcut: '',
        inputMuted: false,
        outputMuted: false,
      }),
    );
    speak();
    ws.receiveAudio(1, [1]);
    expect(ws.audio()).toHaveLength(2);
    expect(MockAudioContext.sources).toHaveLength(2);
  });

  it('ignores the duplicate initial host.state but reports a call terminal state', async () => {
    await render();
    const ws = await connected();
    expect(onStatus).toHaveBeenCalledTimes(1);
    act(() => {
      ws.receive({ type: 'host.state', epoch: 0, status: status('idle') });
    });
    expect(onStatus).toHaveBeenCalledTimes(1);

    act(() => {
      ws.receive({
        type: 'host.state',
        epoch: 1,
        status: status('starting', { callId: 'call-1' }),
      });
    });
    act(() => {
      ws.receive({ type: 'host.state', epoch: 2, status: status('idle') });
    });
    expect(onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'idle',
        available: false,
        blocker: 'host_disconnected',
      }),
    );
  });

  it('keeps a fresh lease while the previous host finishes stopping', async () => {
    await render();
    const ws = await connected({ takeover: true });
    act(() => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('stopping') });
      ws.receive({ type: 'host.state', epoch: 2, status: status('idle') });
    });
    expect(track.stop).not.toHaveBeenCalled();
    expect(host!.phase).toBe('connected');
  });

  it.each(['idle', 'error', 'unavailable'])(
    'releases a call ending in %s without waiting for socket close',
    async (state) => {
      await render();
      const ws = await connected();
      expect(track.stop).not.toHaveBeenCalled();
      act(() =>
        ws.receive({
          type: 'host.state',
          epoch: 1,
          status: status('listening'),
        }),
      );
      await act(async () => host!.startSharingScreen());
      act(() =>
        ws.receive({
          type: 'host.state',
          epoch: 1,
          status: status('stopping'),
        }),
      );
      act(() =>
        ws.receive({ type: 'host.state', epoch: 2, status: status(state) }),
      );
      expect(track.stop).toHaveBeenCalledOnce();
      expect(shareHandle.stop).toHaveBeenCalledOnce();
      expect(ws.closedWith).toBe(1000);
      expect(host!.phase).toBe('idle');
      expect(onStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({ state }),
      );
    },
  );

  it('measures the microphone before the call starts, so it can be checked', async () => {
    await render();
    const ws = await connected();

    // Idle: nothing is sent yet, but the meter answers "will it hear me?".
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeCloseTo(0.5, 3);
    expect(host!.inputLevel.current.dropping).toBe(false);
    expect(ws.audio()).toHaveLength(0);

    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeCloseTo(0.5, 3);
    expect(ws.audio()).toHaveLength(1);
  });

  it('stamps every frame, so a meter can tell a stalled callback from silence', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    await connected();
    now.mockReturnValue(1_000);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.at).toBe(1_000);
    now.mockReturnValue(1_064);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.at).toBe(1_064);
    now.mockRestore();
  });

  it('drops the meter to zero when input is muted', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 1,
        status: status('listening', { inputMuted: true }),
      });
    });
    // Not frozen at the last level before the mute.
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBe(0);
  });

  it('reads zero, not the last level, once the socket is no longer open', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    ws.readyState = 2; // CLOSING: the capture callback can still fire
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBe(0);
  });

  it('flags frames it drops during a call, instead of looking healthy', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);

    // The microphone works and the daemon still is not hearing it.
    expect(ws.audio()).toHaveLength(0);
    expect(host!.inputLevel.current).toMatchObject({ dropping: true });
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    // Sending resumes at once; the report itself is held (see below).
    ws.bufferedAmount = 0;
    speak([0.5, -0.5]);
    expect(ws.audio()).toHaveLength(1);
  });

  it('holds the dropping report instead of flickering with the socket buffer', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });

    // bufferedAmount hovering around the limit: over, under, over, under...
    now.mockReturnValue(1_000);
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);
    expect(ws.audio()).toHaveLength(0);

    // The very next frame goes out again — but the report does not flip back
    // 64 ms later, or the flag would strobe at the audio frame rate.
    now.mockReturnValue(1_064);
    ws.bufferedAmount = 0;
    speak([0.5, -0.5]);
    expect(ws.audio()).toHaveLength(1);
    expect(host!.inputLevel.current.dropping).toBe(true);

    now.mockReturnValue(1_400);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);

    // Half a second after the last dropped frame it clears.
    now.mockReturnValue(1_501);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(false);
    expect(ws.audio()).toHaveLength(3);
    now.mockRestore();
  });

  it('ends the dropping report with the call', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    now.mockReturnValue(1_000);
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);

    // The call stops inside the hold window: nothing is being sent by design
    // now, and that is not a fault to keep reporting.
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 2, status: status('idle') });
    });
    now.mockReturnValue(1_064);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(false);
    now.mockRestore();
  });

  it('does not call a backed-up socket "dropping" before the call has started', async () => {
    await render();
    const ws = await connected();
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    // Nothing is sent while idle anyway; that is not a fault to report.
    expect(host!.inputLevel.current.dropping).toBe(false);
  });

  it('drops microphone frames rather than queue them behind a stalled socket', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak();
    expect(ws.audio()).toHaveLength(0);
  });

  it('plays downstream audio and cuts it when the user barges in', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receiveAudio(2, [100, 200, 300]);
      ws.receiveAudio(2, [100, 200, 300]);
    });
    expect(MockAudioContext.sources).toHaveLength(2);
    expect(MockAudioContext.sources[0]!.start).toHaveBeenCalledOnce();

    await act(async () => {
      ws.receive({ type: 'host.clear_output', epoch: 2 });
    });
    expect(
      MockAudioContext.sources.map((s) => s.stop.mock.calls.length),
    ).toEqual([1, 1]);
  });

  it('stays silent while output is muted', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 2,
        status: status('speaking', { outputMuted: true }),
      });
      ws.receiveAudio(2, [100, 200]);
    });
    expect(MockAudioContext.sources).toHaveLength(0);
  });

  it.each([
    [4009, 'A Live Host is already connected.', 'occupied'],
    [4010, 'Superseded by native Live Host.', 'superseded-native'],
    [4010, 'Superseded by another Web Shell tab.', 'superseded-tab'],
    [4003, 'Workspace is not trusted.', 'refused'],
    [1006, '', 'lost'],
  ] as const)(
    'reports close %i (%s) as %s and frees the microphone',
    async (code, reason, expected) => {
      await render();
      const ws = await connected();
      await act(async () => {
        ws.serverClose(code, reason);
      });

      expect(host!.phase).toBe('error');
      expect(host!.closeReason).toBe(expected);
      expect(track.stop).toHaveBeenCalled();
      expect(
        MockAudioContext.instances.every((c) => c.state === 'closed'),
      ).toBe(true);
    },
  );

  it('releases the lease, the microphone and both audio contexts on disconnect', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      host!.disconnect();
    });

    expect(ws.closedWith).toBe(1000);
    expect(track.stop).toHaveBeenCalled();
    expect(MockAudioContext.instances.every((c) => c.state === 'closed')).toBe(
      true,
    );
    expect(host!.phase).toBe('idle');
    // Our own close must not surface as a lost connection.
    expect(host!.closeReason).toBeUndefined();
  });

  it('releases everything when the page goes away', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(ws.closedWith).toBe(1000);
    expect(track.stop).toHaveBeenCalled();
  });

  it('ignores a connection that was abandoned before the microphone arrived', async () => {
    let grant: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValue(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    await render();
    await act(async () => {
      host!.connect();
    });
    await act(async () => {
      host!.disconnect();
    });
    await act(async () => {
      grant({ getTracks: () => [track], getAudioTracks: () => [track] });
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(track.stop).toHaveBeenCalled();
    expect(host!.phase).toBe('idle');
  });

  describe('capture path', () => {
    it('captures on the audio thread when the worklet module loads', async () => {
      const addModule = vi.fn(async () => {});
      MockAudioContext.addModule = addModule;
      await render();
      const ws = await connected();

      expect(host!.captureMode).toBe('worklet');
      expect(addModule).toHaveBeenCalledOnce();
      // A same-origin asset URL: the CSP refuses blob: and data: modules.
      expect(addModule.mock.calls[0]![0]).toMatch(/capture-worklet/);
      const [node] = MockWorkletNode.instances;
      expect(node!.name).toBe('qwen-live-capture');
      expect(node!.options).toMatchObject({
        processorOptions: { frameSize: 1024 },
      });
      // No main-thread capture node alongside it.
      expect(
        MockAudioContext.instances[0]!.createScriptProcessor,
      ).not.toHaveBeenCalled();

      await act(async () => {
        ws.receive({
          type: 'host.state',
          epoch: 7,
          status: status('listening'),
        });
      });
      node!.post([100, -200], 0.25);
      const [frame] = ws.audio();
      const view = new DataView(frame!);
      expect(Number(view.getBigUint64(0))).toBe(7);
      expect(view.getInt16(8, true)).toBe(100);
      expect(view.getInt16(10, true)).toBe(-200);
      expect(host!.inputLevel.current.level).toBe(0.25);
    });

    it('applies the same gates to worklet frames: not before the call, not while muted', async () => {
      MockAudioContext.addModule = async () => {};
      await render();
      const ws = await connected();
      const [node] = MockWorkletNode.instances;

      node!.post([1, 2], 0.5);
      expect(ws.audio()).toHaveLength(0);
      expect(host!.inputLevel.current.level).toBe(0.5);

      await act(async () => {
        ws.receive({
          type: 'host.state',
          epoch: 1,
          status: status('listening', { inputMuted: true }),
        });
      });
      node!.post([1, 2], 0.5);
      expect(ws.audio()).toHaveLength(0);
      expect(host!.inputLevel.current.level).toBe(0);
    });

    it.each([
      ['the browser has no AudioWorklet', undefined, false],
      [
        'the module cannot be loaded (a data: URL under the CSP)',
        async () => {
          throw new Error('Refused to load the script');
        },
        false,
      ],
      ['the processor cannot be constructed', async () => {}, true],
    ] as const)(
      'falls back to the main-thread node when %s',
      async (_label, addModule, failConstruction) => {
        MockAudioContext.addModule = addModule;
        MockWorkletNode.failConstruction = failConstruction;
        await render();
        const ws = await connected();

        expect(host!.captureMode).toBe('script-processor');
        expect(host!.phase).toBe('connected');
        await act(async () => {
          ws.receive({
            type: 'host.state',
            epoch: 1,
            status: status('listening'),
          });
        });
        speak([1, -1]);
        expect(ws.audio()).toHaveLength(1);
      },
    );

    it('shuts the worklet down with the connection', async () => {
      MockAudioContext.addModule = async () => {};
      await render();
      await connected();
      const [node] = MockWorkletNode.instances;
      await act(async () => {
        host!.disconnect();
      });

      expect(node!.port.onmessage).toBeNull();
      expect(node!.port.close).toHaveBeenCalledOnce();
      expect(node!.disconnect).toHaveBeenCalled();
      expect(host!.captureMode).toBeUndefined();
    });

    it('builds nothing for a connect abandoned while the module was loading', async () => {
      let loaded: () => void = () => {};
      MockAudioContext.addModule = () =>
        new Promise<void>((resolve) => {
          loaded = resolve;
        });
      await render();
      await act(async () => {
        host!.connect();
      });
      await act(async () => {
        host!.disconnect();
      });
      await act(async () => {
        loaded();
      });

      // A node parked in the shared resources now would belong to the next
      // connect, and nothing would ever release it.
      expect(MockWorkletNode.instances).toHaveLength(0);
      expect(MockWebSocket.instances).toHaveLength(0);
      expect(host!.phase).toBe('idle');
      expect(host!.captureMode).toBeUndefined();
    });
  });
});

describe('continuous screen feed', () => {
  async function feeding() {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.welcome',
        screenFeedV1: true,
        epoch: 1,
        status: status('listening'),
      });
      await host!.startSharingScreen();
    });
    const feedId = host!.screenFeed.feedId!;
    await act(async () =>
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 1,
        feedId,
        phase: 'starting',
      }),
    );
    return { ws, feedId };
  }

  it('keeps old daemons on demand without unsupported commands', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
      await host!.startSharingScreen();
    });
    expect(
      ws
        .text()
        .some((message) =>
          String(message['type']).startsWith('host.screen_feed'),
        ),
    ).toBe(false);
  });

  it('automatically starts when a call becomes ready after sharing', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.welcome',
        screenFeedV1: true,
        epoch: 0,
        status: status('idle'),
      });
      await host!.startSharingScreen();
    });
    expect(host!.screenFeed.phase).toBe('idle');
    await act(async () =>
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') }),
    );
    expect(ws.text().at(-1)).toMatchObject({
      type: 'host.screen_feed_start',
      epoch: 1,
    });
  });

  it('starts automatically during an active call and sends frames after the starting acknowledgement', async () => {
    const { ws, feedId } = await feeding();
    expect(ws.text()).toContainEqual({
      type: 'host.screen_feed_frame',
      epoch: 1,
      feedId,
      image: 'ZmFrZS1qcGVn',
    });
    expect(host!.screenShare.sharing).toBe(true);
  });

  it.each(['stop', 'revoke', 'disconnect', 'callEnd'])(
    'cancels the feed on %s and ignores late replies',
    async (operation) => {
      const { ws, feedId } = await feeding();
      await act(async () => {
        if (operation === 'stop') host!.stopSharingScreen();
        else if (operation === 'revoke') shareEnded!();
        else if (operation === 'disconnect') host!.disconnect();
        else
          ws.receive({ type: 'host.state', epoch: 1, status: status('idle') });
      });
      expect(ws.text().at(-1)).toEqual({
        type: 'host.screen_feed_stop',
        epoch: 1,
        feedId,
      });
      await act(async () =>
        ws.receive({
          type: 'host.screen_feed_state',
          epoch: 1,
          feedId,
          phase: 'streaming',
        }),
      );
      expect(host!.screenFeed.phase).not.toBe('streaming');
    },
  );

  it('revokes an active share on a new epoch before any new feed can reuse its pending encode', async () => {
    let resolve!: (frame: {
      image: string;
      width: number;
      height: number;
    }) => void;
    shareHandle.grab.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { ws, feedId } = await feeding();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 2, status: status('listening') });
      const latestStart = ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start')
        .at(-1)!;
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 2,
        feedId: latestStart['feedId'],
        phase: 'starting',
      });
      resolve({ image: 'old-feed', width: 1, height: 1 });
    });
    expect(ws.text()).toContainEqual({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId,
    });
    expect(ws.text().some((message) => message['image'] === 'old-feed')).toBe(
      false,
    );
    expect(host!.screenFeed.phase).toBe('stopped');
    expect(host!.screenShare.sharing).toBe(false);
    expect(shareHandle.stop).toHaveBeenCalled();
    expect(shareHandle.grab).toHaveBeenCalledTimes(1);
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(1);
  });

  it('does not retry an errored feed on periodic state updates but permits a new share', async () => {
    const { ws, feedId } = await feeding();
    await act(async () => {
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 1,
        feedId,
        phase: 'error',
        message: 'failed',
      });
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
      ws.receive({ type: 'host.state', epoch: 1, status: status('thinking') });
    });
    expect(host!.screenFeed.phase).toBe('error');
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(1);
    await act(async () => host!.startSharingScreen());
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(2);
  });

  it.each(['listening', 'starting'])(
    'discards a pending screen picker when a %s call ends',
    async (state) => {
      await render();
      const ws = await connected();
      let resolve!: (value: typeof shareHandle) => void;
      startShare.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      let pending!: Promise<void>;
      await act(async () => {
        ws.receive({ type: 'host.state', epoch: 1, status: status(state) });
        pending = host!.startSharingScreen();
        ws.receive({ type: 'host.state', epoch: 1, status: status('idle') });
      });
      await act(async () => {
        resolve(shareHandle);
        await pending;
      });
      expect(host!.screenShare.sharing).toBe(false);
      expect(shareHandle.stop).toHaveBeenCalled();
    },
  );
});
