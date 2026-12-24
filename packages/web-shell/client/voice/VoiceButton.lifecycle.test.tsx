/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n.js';
import { VoiceButton, type VoiceButtonHandle } from './VoiceButton.js';
import {
  deferGetUserMedia,
  MockAudioContext,
  MockWebSocket,
  resetVoiceCaptureTestHarness,
  track,
} from './useVoiceCapture.test-helpers.js';
import { resolveVoiceWorkspaceTarget } from './voice-workspace-target.js';

const { workspace, connection, signals } = vi.hoisted(() => ({
  workspace: {
    baseUrl: 'https://voice.test',
    client: { workspaceVoice: vi.fn() },
    capabilities: {
      features: ['voice_transcribe'],
      workspaces: [] as DaemonWorkspaceCapability[],
    },
  },
  connection: { workspaceCwd: '/a', sessionId: 'one' },
  signals: { settingsVersion: 0, voiceSettingsVersion: 0 },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspace,
  useConnection: () => connection,
  useWorkspaceEventSignals: () => signals,
}));

const probe = workspace.client.workspaceVoice;
const enabled = { enabled: true, mode: 'tap', workspaceCwd: '/a' };
const onInsert = vi.fn();
const ref = createRef<VoiceButtonHandle>();
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetVoiceCaptureTestHarness();
  connection.sessionId = 'one';
  workspace.capabilities.features = ['voice_transcribe'];
  workspace.capabilities.workspaces = [
    {
      id: 'a',
      cwd: '/a',
      primary: true,
      trusted: true,
      workspaceGeneration: 'v1',
    },
  ];
  signals.settingsVersion = signals.voiceSettingsVersion = 0;
  probe.mockReset().mockResolvedValue(enabled);
  onInsert.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(sessionKey = connection.sessionId) {
  const target = resolveVoiceWorkspaceTarget({
    capabilities: {
      v: 1,
      mode: 'http-bridge',
      modelServices: [],
      ...workspace.capabilities,
    },
    intendedCwd: connection.workspaceCwd,
    sessionId: connection.sessionId,
  });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <VoiceButton
          ref={ref}
          disabled={false}
          onInsert={onInsert}
          target={target}
          sessionKey={sessionKey}
        />
      </I18nProvider>,
    );
  });
}

function click() {
  return act(async () => container.querySelector('button')!.click());
}

async function record() {
  await render();
  await click();
  const ws = MockWebSocket.latest!;
  act(() => ws.onopen!());
  expect(ws.sent).toEqual(['{"type":"start"}']);
  return ws;
}

function pendingStatus() {
  let resolve!: (value: typeof enabled) => void;
  const promise = new Promise<typeof enabled>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const frame = {
  inputBuffer: { getChannelData: () => new Float32Array([0.2]) },
} as unknown as AudioProcessingEvent;

it('keeps the same microphone, interim and pending final across unrelated settings', async () => {
  await render();
  await click();
  const ws = MockWebSocket.latest!;
  ws.readyState = 0;
  signals.settingsVersion++;
  await render();
  expect(ws.readyState).toBe(0);
  act(() => {
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen!();
    ws.onmessage!(
      new MessageEvent('message', {
        data: '{"type":"interim","text":"hello"}',
      }),
    );
    window.dispatchEvent(new Event('blur'));
  });
  signals.settingsVersion++;
  await render();
  expect(container.textContent).toContain('hello');
  act(() => MockAudioContext.latestProcessor!.onaudioprocess!(frame));
  expect(ws.sent).toEqual(['{"type":"start"}', expect.any(ArrayBuffer)]);
  expect(track.stop).not.toHaveBeenCalled();
  await click();
  signals.settingsVersion++;
  await render();
  act(() =>
    ws.onmessage!(
      new MessageEvent('message', {
        data: '{"type":"final","text":"hello world"}',
      }),
    ),
  );
  expect(onInsert).toHaveBeenCalledExactlyOnceWith('hello world');
  expect(probe).toHaveBeenCalledOnce();
});

it.each([
  'disabled',
  'feature lost',
  'untrusted',
  'removed',
  're-registered',
  'replaced',
  'owner',
  'session',
])('invalidates the active capture on %s', async (reason) => {
  const ws = await record();
  const lateMessage = ws.onmessage!;
  const pending = pendingStatus();
  probe.mockReturnValueOnce(pending.promise);
  if (reason === 'disabled') {
    signals.settingsVersion++;
    signals.voiceSettingsVersion++;
  }
  if (reason === 'feature lost') workspace.capabilities.features = [];
  if (reason === 'untrusted')
    workspace.capabilities.workspaces[0].trusted = false;
  if (reason === 'removed') workspace.capabilities.workspaces = [];
  if (reason === 're-registered')
    workspace.capabilities.workspaces[0].workspaceGeneration = 'v2';
  if (reason === 'replaced') workspace.capabilities.workspaces[0].id = 'b';
  if (reason === 'owner') connection.sessionId = 'two';
  await render(reason === 'session' ? 'two' : 'one');
  expect(track.stop).toHaveBeenCalledOnce();
  expect(MockAudioContext.latest!.close).toHaveBeenCalledOnce();
  expect(ws.sent).toContain('{"type":"abort"}');
  expect(container.querySelector('button')).toBeNull();
  act(() =>
    lateMessage(
      new MessageEvent('message', { data: '{"type":"final","text":"stale"}' }),
    ),
  );
  expect(onInsert).not.toHaveBeenCalled();
  await act(async () => pending.resolve({ ...enabled, enabled: false }));
  expect(container.querySelector('button')).toBeNull();
});

it('does not inherit a pending enabled read after switching away and back', async () => {
  const stale = pendingStatus();
  probe
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({ ...enabled, enabled: false });
  await render();
  expect(container.querySelector('button')).toBeNull();
  connection.sessionId = 'two';
  await render();
  connection.sessionId = 'one';
  await render();
  await act(async () => stale.resolve(enabled));
  expect(container.querySelector('button')).toBeNull();
  expect(probe).toHaveBeenCalledTimes(3);
});

it('ignores a late disable after a newer probe granted a fresh recording', async () => {
  const stale = pendingStatus();
  probe.mockReturnValueOnce(stale.promise);
  await render();
  signals.settingsVersion++;
  signals.voiceSettingsVersion++;
  const ws = await record();
  await act(async () => stale.resolve({ ...enabled, enabled: false }));
  act(() => MockAudioContext.latestProcessor!.onaudioprocess!(frame));
  expect(ws.sent).toEqual(['{"type":"start"}', expect.any(ArrayBuffer)]);
  expect(track.stop).not.toHaveBeenCalled();
});

it('drops a pending flush on failed revalidation and ignores older success', async () => {
  const ws = await record();
  let flushed!: Promise<string>;
  act(() => {
    flushed = ref.current!.flush();
  });
  const stale = pendingStatus();
  probe
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValueOnce(new Error('offline'));
  signals.settingsVersion++;
  signals.voiceSettingsVersion++;
  await render();
  expect(ws.readyState).toBe(3);
  expect(await flushed).toBe('');
  signals.settingsVersion++;
  signals.voiceSettingsVersion++;
  await render();
  await act(async () => stale.resolve(enabled));
  expect(container.querySelector('button')).toBeNull();
  expect(onInsert).not.toHaveBeenCalled();
});

it.each(['ended', 'suspended', 'interrupted', 'closed'])(
  'releases on %s and isolates queued callbacks from retry',
  async (event) => {
    const ws = await record();
    const context = MockAudioContext.latest!;
    const processor = MockAudioContext.latestProcessor!;
    const sendFrame = processor.onaudioprocess!;
    const ended = track.onended;
    const changed = context.onstatechange;
    act(() => {
      if (event === 'ended') {
        track.readyState = 'ended';
        ended?.();
      } else {
        context.state = event;
        changed?.();
      }
    });
    expect(ws.readyState).toBe(3);
    expect(processor.onaudioprocess).toBeNull();
    act(() => sendFrame(frame));
    expect(ws.sent).toEqual(['{"type":"start"}']);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(track.onended).toBeNull();
    expect(context.state).toBe('closed');
    expect(context.onstatechange).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toMatch(
      /interrupted/i,
    );
    track.readyState = 'live';
    await click();
    const next = MockWebSocket.latest!;
    expect(next).not.toBe(ws);
    act(() => {
      next.onopen!();
      ended?.();
      changed?.();
      MockAudioContext.latestProcessor!.onaudioprocess!(frame);
    });
    expect(next.sent).toEqual(['{"type":"start"}', expect.any(ArrayBuffer)]);
    expect(container.querySelector('[role="status"]')).toBeNull();
  },
);

it.each(['ended', 'suspended'])(
  'rejects PCM queued before the %s notification',
  async (state) => {
    const ws = await record();
    if (state === 'ended') track.readyState = state;
    else MockAudioContext.latest!.state = state;
    act(() => MockAudioContext.latestProcessor!.onaudioprocess!(frame));
    expect(ws.sent).toEqual(['{"type":"start"}']);
    expect(ws.readyState).toBe(3);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(container.textContent).toMatch(/interrupted/i);
  },
);

it.each(['event', 'state'])(
  'drops buffered PCM on an ended track (%s) before the socket opens',
  async (source) => {
    await render();
    await click();
    const ws = MockWebSocket.latest!;
    const lateOpen = ws.onopen!;
    act(() => {
      MockAudioContext.latestProcessor!.onaudioprocess!(frame);
      track.readyState = 'ended';
      if (source === 'event') track.onended!();
      lateOpen();
    });
    expect(ws.sent).toEqual([]);
    expect(ws.readyState).toBe(3);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(container.textContent).toMatch(/interrupted/i);
  },
);

it.each(['closed', 'interrupted', 'ended'])(
  'rejects %s audio during microphone setup',
  async (state) => {
    const mic = deferGetUserMedia();
    await render();
    await click();
    const context = MockAudioContext.latest!;
    act(() => {
      if (state === 'ended') track.readyState = state;
      else context.state = state;
      context.onstatechange?.();
    });
    if (state === 'closed') expect(MockWebSocket.latest!.readyState).toBe(3);
    await act(async () => mic.resolve({ getTracks: () => [track] }));
    expect(MockWebSocket.latest!.readyState).toBe(3);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.createScriptProcessor).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/interrupted/i);
  },
);

it('ignores queued device events and PCM after an intentional stop', async () => {
  const ws = await record();
  const ended = track.onended!;
  const changed = MockAudioContext.latest!.onstatechange!;
  const queued = MockAudioContext.latestProcessor!.onaudioprocess!;
  await click();
  act(() => {
    ended();
    changed();
    queued(frame);
  });
  expect(ws.sent).toEqual([
    '{"type":"start"}',
    '{"type":"stop","sessionId":"one"}',
  ]);
  act(() =>
    ws.onmessage!(
      new MessageEvent('message', { data: '{"type":"final","text":"ok"}' }),
    ),
  );
  expect(onInsert).toHaveBeenCalledExactlyOnceWith('ok');
});
