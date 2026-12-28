/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { useVoiceCapture, type UseVoiceCaptureReturn } from './useVoiceCapture';

export type MockTrack = { stop: ReturnType<typeof vi.fn> };

export interface DeferredStream {
  getTracks: () => MockTrack[];
}

export class MockWebSocket {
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

export class MockAudioContext {
  static latest: MockAudioContext | undefined;
  static latestProcessor:
    | (ReturnType<typeof node> & {
        onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
      })
    | undefined;

  state = 'running';
  onstatechange: (() => void) | null = null;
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

export const onFinal = vi.fn();
export const onError = vi.fn();
export const onUnexpectedClose = vi.fn();
export const track = {
  stop: vi.fn(),
  onended: null as (() => void) | null,
  readyState: 'live',
};

export interface VoiceTestOptions {
  baseUrl: string;
  token?: string;
  ownerKey: string;
  streamPath: string;
  sessionId?: string;
}

export function createVoiceTestHost(
  getOptions: () => VoiceTestOptions,
  setCapture: (capture: UseVoiceCaptureReturn) => void,
): React.ComponentType {
  return function VoiceTestHost() {
    const options = getOptions();
    const capture = useVoiceCapture({
      baseUrl: options.baseUrl,
      token: options.token,
      target: { ownerKey: options.ownerKey, streamPath: options.streamPath },
      sessionId: options.sessionId,
      onFinal,
      onError,
      onUnexpectedClose,
    });
    setCapture(capture);
    return null;
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderTestHost(TestHost: React.ComponentType) {
  return act(async () => {
    root?.render(
      React.createElement(
        I18nProvider,
        { language: 'zh-CN' },
        React.createElement(TestHost),
      ),
    );
  });
}

export async function mountVoiceTestHost(
  TestHost: React.ComponentType,
): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await renderTestHost(TestHost);
}

export async function rerenderVoiceTestHost(
  TestHost: React.ComponentType,
): Promise<void> {
  await renderTestHost(TestHost);
}

export function unmountVoiceTestHost(): void {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
}

export async function cleanupVoiceTestHost(): Promise<void> {
  if (root) {
    const mountedRoot = root;
    root = null;
    await act(async () => {
      mountedRoot.unmount();
    });
  }
  container?.remove();
  container = null;
}

export function installVoiceCaptureTestEnvironment(): void {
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
}

export function resetVoiceCaptureTestHarness(): void {
  onFinal.mockReset();
  onError.mockReset();
  onUnexpectedClose.mockReset();
  track.stop.mockReset();
  track.onended = null;
  track.readyState = 'live';
  installVoiceCaptureTestEnvironment();
}

export function deferGetUserMedia() {
  let resolve: ((stream: DeferredStream) => void) | undefined;
  let reject: ((error: unknown) => void) | undefined;
  const getUserMedia = vi.fn(
    () =>
      new Promise<DeferredStream>((res, rej) => {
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
    resolve(stream: DeferredStream) {
      if (!resolve) throw new Error('getUserMedia was not called');
      resolve(stream);
    },
    reject(error: unknown) {
      if (!reject) throw new Error('getUserMedia was not called');
      reject(error);
    },
  };
}

export function stallAudioResume(): ReturnType<typeof vi.fn> {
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
