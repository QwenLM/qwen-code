// @vitest-environment jsdom

import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceButton, type LiveVoiceButtonHandle } from './LiveVoiceButton';
import type { UseLiveVoiceResult } from './useLiveVoice';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  result: {
    supported: true,
    nativeSupported: true,
    browserSupported: false,
    browserHost: {
      phase: 'idle' as const,
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
      muteLocally: vi.fn(),
      screenShare: {
        supported: false,
        sharing: false,
        label: undefined,
        errorMessage: undefined,
        lastLookAt: undefined,
        requestedWhileIdle: false,
      },
      startSharingScreen: vi.fn(async () => undefined),
      stopSharingScreen: vi.fn(),
      screenFeed: { supported: false, phase: 'idle' },
    },
    status: {
      v: 1 as const,
      available: false,
      state: 'unavailable' as const,
      shortcut: 'Command+Q',
      blocker: 'host_missing' as const,
      requirements: { host: 'missing' as const },
    },
    loading: false,
    mutating: false,
    refresh: vi.fn(async () => undefined),
    begin: vi.fn(),
    cancelPending: vi.fn(),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setMute: vi.fn(async () => undefined),
  } as UseLiveVoiceResult,
}));

vi.mock('./useLiveVoice', () => ({
  useLiveVoice: () => mocks.result,
}));

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mount(
  props: ComponentProps<typeof LiveVoiceButton> = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<LiveVoiceButton {...props} />));
  mounted.push({ root, container });
  return container;
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function flushRefresh(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonNamed(name: string): HTMLButtonElement {
  const button = [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === name,
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Button ${name} was not rendered`);
  }
  return button;
}

beforeEach(() => {
  mocks.result.supported = true;
  mocks.result.nativeSupported = true;
  mocks.result.browserSupported = false;
  mocks.result.status = {
    v: 1,
    available: false,
    state: 'unavailable',
    shortcut: 'Command+Q',
    blocker: 'host_missing',
    requirements: { host: 'missing' },
  };
  mocks.result.loading = false;
  mocks.result.mutating = false;
  mocks.result.refresh.mockClear();
  mocks.result.begin.mockClear();
  mocks.result.cancelPending.mockClear();
  mocks.result.start.mockClear();
  mocks.result.stop.mockClear();
  mocks.result.setMute.mockClear();
  mocks.result.browserHost.connect.mockClear();
  mocks.result.browserHost.disconnect.mockClear();
  const getUserMedia = navigator.mediaDevices?.getUserMedia;
  if (getUserMedia && vi.isMockFunction(getUserMedia)) {
    getUserMedia.mockClear();
  }
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.body.replaceChildren();
});

describe('LiveVoiceButton', () => {
  it('moves its trigger into the sidebar without starting or interrupting a call', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const container = mount({
      portalContainer: slot,
      hideInactiveTrigger: true,
    });
    expect(slot.querySelector('button')).not.toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(mocks.result.begin).not.toHaveBeenCalled();
    expect(mocks.result.browserHost.connect).not.toHaveBeenCalled();
    expect(mocks.result.start).not.toHaveBeenCalled();

    mocks.result.status = {
      ...mocks.result.status!,
      available: true,
      state: 'listening',
    };
    act(() =>
      mounted.at(-1)!.root.render(<LiveVoiceButton portalContainer={slot} />),
    );
    click(slot.querySelector('button')!);
    expect(document.querySelector('[data-live-mute-input]')).not.toBeNull();
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(slot.querySelector('button')).toBeNull();
    expect(container.querySelector('button')).not.toBeNull();
    expect(document.querySelector('[data-live-mute-input]')).not.toBeNull();
    expect(mocks.result.stop).not.toHaveBeenCalled();
    expect(mocks.result.browserHost.disconnect).not.toHaveBeenCalled();
    click(document.querySelector('[data-live-mute-input]')!);
    expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });
  });

  it('stays absent when the daemon lacks realtime_voice', () => {
    mocks.result.supported = false;
    const container = mount();

    expect(container.querySelector('button')).toBeNull();
  });

  it('refreshes Live status when the dialog opens', () => {
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');

    click(trigger);

    expect(mocks.result.refresh).toHaveBeenCalledOnce();
  });

  it('releases the pending browser microphone when setup is dismissed', () => {
    mocks.result.browserSupported = true;
    mocks.result.nativeSupported = false;
    const container = mount();
    click(container.querySelector('button')!);
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();

    click(document.querySelector('[data-slot="dialog-close"]')!);

    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(mocks.result.cancelPending).toHaveBeenCalledOnce();
  });

  it('shows the hard gate and refuses start while Host is missing', () => {
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(document.body.textContent).toContain('live.noFallback');
    expect(document.body.textContent).not.toContain('live.startOrResume');
    expect(document.body.textContent).not.toContain('live.newConversation');
    click(buttonNamed('live.refresh'));
    expect(mocks.result.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  it('waits for the open status check, then starts a new conversation when ready', async () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      requirements: {
        host: 'ready',
        microphone: 'ready',
        accessibility: 'ready',
        screenRecording: 'ready',
        provider: 'ready',
      },
    };
    let finishRefresh!: () => void;
    mocks.result.refresh.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRefresh = resolve)),
    );
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(mocks.result.refresh).toHaveBeenCalledWith(true);
    expect(mocks.result.start).not.toHaveBeenCalled();
    await act(async () => finishRefresh());
    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(mocks.result.begin).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();
    expect(document.querySelector('[data-live-screen-share]')).toBeNull();
    expect(document.querySelector('[data-live-hangup]')).toBeNull();
    expect(document.querySelector('[data-live-more]')).toBeNull();
    expect(document.querySelector('[data-live-captions]')).toBeNull();

    mocks.result.status = { ...mocks.result.status, state: 'listening' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(document.querySelector('[data-live-establishing]')).toBeNull();
    mocks.result.status = { ...mocks.result.status, state: 'idle' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).toHaveBeenCalledOnce();
  });

  it('opens a new conversation again after the previous one stopped', async () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
    };
    const container = mount();
    click(container.querySelector('button')!);
    await flushRefresh();
    expect(mocks.result.start).toHaveBeenCalledTimes(1);
    click(document.querySelector('[data-slot="dialog-close"]')!);
    click(container.querySelector('button')!);
    await flushRefresh();
    expect(mocks.result.start).toHaveBeenCalledTimes(2);
    expect(mocks.result.start).toHaveBeenNthCalledWith(2, 'new');
  });

  it('does not replace a call found active by the open status check', async () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'native' },
    };
    let finishRefresh!: () => void;
    mocks.result.refresh.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRefresh = resolve)),
    );
    const container = mount();
    click(container.querySelector('button')!);
    expect(mocks.result.start).not.toHaveBeenCalled();
    mocks.result.status = {
      ...mocks.result.status,
      state: 'listening',
      callId: 'external-call',
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    await act(async () => finishRefresh());
    expect(mocks.result.start).not.toHaveBeenCalled();
    // Ending the external call later must not resurrect the discarded open.
    mocks.result.status = { ...mocks.result.status, state: 'idle' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not restart an externally stopped call when opened to manage it (controlled: %s)',
    (controlled) => {
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      };
      const props = controlled ? { open: true } : {};
      const container = mount(props);
      if (!controlled) click(container.querySelector('button')!);
      expect(mocks.result.start).not.toHaveBeenCalled();

      mocks.result.status = { ...mocks.result.status, state: 'idle' };
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));

      expect(mocks.result.start).not.toHaveBeenCalled();
      expect(mocks.result.begin).not.toHaveBeenCalled();
    },
  );

  it('lets an active call mute or stop without browser audio capture', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: 'Command+Q',
      inputMuted: false,
      outputMuted: false,
      transcript: '看看当前页面',
      caption: '当前页面是文档编辑器。',
      statusText: 'Reading screen…',
    };
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(buttonNamed('live.muteInput').getAttribute('aria-label')).toBe(
      'live.muteInput',
    );
    expect(buttonNamed('live.muteInput').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(buttonNamed('live.muteOutput').getAttribute('title')).toBe(
      'live.muteOutput',
    );
    click(buttonNamed('live.muteInput'));
    click(buttonNamed('live.muteOutput'));
    click(buttonNamed('live.stop'));

    expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });
    expect(mocks.result.setMute).toHaveBeenCalledWith({ outputMuted: true });
    expect(document.body.textContent).not.toContain('看看当前页面');
    expect(document.body.textContent).not.toContain('当前页面是文档编辑器。');
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
    expect(document.body.textContent).not.toContain('live.newConversation');
    expect(mocks.result.start).not.toHaveBeenCalled();
    expect(navigator.mediaDevices?.getUserMedia).not.toHaveBeenCalled();
  });
});

describe('LiveVoiceButton as a browser Host', () => {
  function openDialog(): void {
    const trigger = mount().querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);
  }

  beforeEach(() => {
    mocks.result.nativeSupported = false;
    mocks.result.browserSupported = true;
    mocks.result.status = {
      v: 1,
      available: false,
      state: 'unavailable',
      shortcut: '',
      blocker: 'host_missing',
      message: 'Qwen Live Host is not connected.',
      requirements: { host: 'missing' },
    };
    mocks.result.browserHost = {
      phase: 'idle',
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
      muteLocally: vi.fn(),
      screenShare: {
        supported: false,
        sharing: false,
        label: undefined,
        errorMessage: undefined,
        lastLookAt: undefined,
        requestedWhileIdle: false,
      },
      startSharingScreen: vi.fn(async () => undefined),
      stopSharingScreen: vi.fn(),
      screenFeed: { supported: false, phase: 'idle' },
    };
  });

  afterEach(() => {
    mocks.result.nativeSupported = true;
    mocks.result.browserSupported = false;
  });

  it('connects this tab on the first click instead of showing a setup gate', () => {
    openDialog();

    expect(document.body.textContent).not.toContain('live.noFallback');
    expect(document.body.textContent).toContain(
      'live.browser.setupDescription',
    );
    // The daemon's "Qwen Live Host is not connected" is about the native app.
    expect(document.body.textContent).not.toContain('Qwen Live Host');
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith();
  });

  it('drives the call from this tab once it holds the lease', async () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: 'web-shell', protocolVersion: 9, kind: 'browser' },
    };
    openDialog();
    await flushRefresh();

    expect(document.body.textContent).toContain(
      'live.browser.readyDescription',
    );
    // A page has no global shortcut to advertise.
    expect(document.body.textContent).not.toContain('live.shortcutHint');
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(document.querySelector('[data-live-browser-connect]')).toBeNull();
  });

  it('starts after the browser lease arrives and releases the microphone on hangup', async () => {
    openDialog();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    await flushRefresh();
    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');

    mocks.result.status = { ...mocks.result.status, state: 'listening' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    click(buttonNamed('live.stop'));
    await act(async () => Promise.resolve());
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
  });

  it('does not label a connectable browser as broken or open the microphone with invalid configuration', () => {
    const trigger = mount().querySelector('button')!;
    expect(trigger.dataset.available).not.toBe('false');
    mocks.result.status = {
      ...mocks.result.status!,
      blocker: 'provider_config',
      message: 'Invalid provider',
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    click(trigger);
    expect(mocks.result.browserHost.connect).not.toHaveBeenCalled();
    expect(mocks.result.begin).not.toHaveBeenCalled();
    expect(document.querySelector('[data-live-browser-connect]')).toBeNull();
    expect(document.body.textContent).toContain('live.providerConfig');
  });

  it('cancels a local start on dismiss but not a remote start', async () => {
    openDialog();
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    const rerender = () =>
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    rerender();
    await flushRefresh();
    expect(mocks.result.start).toHaveBeenCalledOnce();
    mocks.result.status = { ...mocks.result.status, state: 'starting' };
    rerender();
    click(buttonNamed('settings.liveSetup.cancel'));
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'idle';
    mocks.result.status = { ...mocks.result.status, host: { kind: 'native' } };
    rerender();
    click(mounted.at(-1)!.container.querySelector('button')!);
    click(document.querySelector('[data-slot="dialog-close"]')!);
    expect(mocks.result.stop).toHaveBeenCalledOnce();
  });

  it('keeps controls available during refresh and releases media before a pending stop settles', async () => {
    let finishStop!: () => void;
    mocks.result.stop.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishStop = resolve)),
    );
    mocks.result.loading = true;
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(buttonNamed('live.muteInput').disabled).toBe(false);
    expect(buttonNamed('live.muteOutput').disabled).toBe(false);
    mocks.result.mutating = true;
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    act(() => buttonNamed('live.stop').click());
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    await act(async () => finishStop());
  });

  it('does not start a new call after an explicitly taken-over active call ends', async () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    const container = mount();
    click(container.querySelector('button')!);
    await flushRefresh();
    click(buttonNamed('live.browser.takeOver'));
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      ...mocks.result.status,
      state: 'listening',
      callId: 'other-call',
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    await flushRefresh();
    expect(mocks.result.start).not.toHaveBeenCalled();

    mocks.result.status = {
      ...mocks.result.status,
      state: 'idle',
      callId: undefined,
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    await flushRefresh();
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  it('drops an active-call takeover if the call ends before the host connects', async () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      callId: 'other-call',
      shortcut: '',
      host: { kind: 'browser' },
    };
    const container = mount();
    click(container.querySelector('button')!);
    await flushRefresh();
    click(buttonNamed('live.browser.takeOver'));
    mocks.result.browserHost.phase = 'connecting';
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    mocks.result.status = {
      ...mocks.result.status,
      state: 'idle',
      callId: undefined,
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    await flushRefresh();
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  it('keeps the restart intent through an immediate disconnect and a pending stop', async () => {
    let finishStop!: () => void;
    mocks.result.stop.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishStop = resolve)),
    );
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.disconnect.mockImplementationOnce(() => {
      mocks.result.browserHost.phase = 'idle';
    });
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      callId: 'call-1',
      shortcut: '',
      host: { kind: 'browser' },
    };
    const container = mount();
    click(container.querySelector('button')!);
    await flushRefresh();
    click(buttonNamed('live.stop'));
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.phase).toBe('idle');
    mocks.result.mutating = true;
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));

    // Reopen before the stop response: reconnect now, but do not start twice.
    click(container.querySelector('button')!);
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    await flushRefresh();
    expect(mocks.result.start).not.toHaveBeenCalled();
    mocks.result.browserHost.phase = 'connected';
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    // The new socket reports idle while the previous stop still holds mutating.
    mocks.result.status = {
      ...mocks.result.status,
      state: 'idle',
      callId: undefined,
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).not.toHaveBeenCalled();

    await act(async () => {
      mocks.result.mutating = false;
      finishStop();
      await Promise.resolve();
    });
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    await flushRefresh();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');
  });

  it('shows the microphone level only while this tab is the endpoint', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(document.querySelector('[data-live-level-meter]')).not.toBeNull();
    expect(
      document
        .querySelector('[data-live-level-meter]')
        ?.getAttribute('data-muted'),
    ).toBe('false');
  });

  it('marks the meter muted when input is muted', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      inputMuted: true,
      host: { kind: 'browser' },
    };
    openDialog();
    expect(
      document
        .querySelector('[data-live-level-meter]')
        ?.getAttribute('data-muted'),
    ).toBe('true');
  });

  it('offers the screen only where this tab is the endpoint and can share', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      ...mocks.result.browserHost.screenShare,
      supported: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    const toggle = document.querySelector('[data-live-screen-share-toggle]');
    expect(toggle?.textContent).toBe('live.browser.startScreenShare');
    act(() => {
      (toggle as HTMLButtonElement).click();
    });
    // Called straight from the click: getDisplayMedia needs the gesture.
    expect(mocks.result.browserHost.startSharingScreen).toHaveBeenCalledOnce();
  });

  it('shows passive live feed status with no extra input or start control', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare.supported = true;
    mocks.result.browserHost.screenShare.sharing = true;
    mocks.result.browserHost.screenFeed = {
      supported: true,
      phase: 'streaming',
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    const panel = document.querySelector('[data-live-screen-feed]')!;
    expect(panel.textContent).toContain('live.feed.streaming');
    expect(panel.querySelector('input')).toBeNull();
    expect(panel.querySelector('button')).toBeNull();
  });

  it('keeps the screen out of the native remote-control form', () => {
    mocks.result.browserHost.screenShare = {
      ...mocks.result.browserHost.screenShare,
      supported: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: {},
    };
    openDialog();

    expect(document.querySelector('[data-live-screen-share]')).toBeNull();
  });

  it('names what is shared and announces each look', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      supported: true,
      sharing: true,
      label: 'Terminal',
      errorMessage: undefined,
      lastLookAt: 1234,
      requestedWhileIdle: false,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'thinking',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(
      document.querySelector('[data-live-screen-share-label]')?.textContent,
    ).toBe('live.browser.sharingNamed');
    expect(
      document.querySelector('[data-live-screen-share-toggle]')?.textContent,
    ).toBe('live.browser.stopScreenShare');
    // A look leaves no other trace: the transcript shows the reply, not what
    // was read to produce it.
    expect(document.querySelector('[data-live-looked]')?.textContent).toBe(
      'live.browser.lookedAtScreen',
    );
  });

  it('points at the share button when the model asked and nothing is shared', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      supported: true,
      sharing: false,
      label: undefined,
      errorMessage: undefined,
      lastLookAt: undefined,
      requestedWhileIdle: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(
      document.querySelector('[data-live-screen-share-requested]')?.textContent,
    ).toBe('live.browser.screenRequested');
    expect(document.querySelector('[data-live-looked]')?.textContent).toBe('');
  });

  it('records which capture path is live, for support', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.captureMode = 'worklet';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(
      document
        .querySelector('[data-live-capture]')
        ?.getAttribute('data-live-capture'),
    ).toBe('worklet');
  });

  it('has a status region ready, and empty, while this tab is the endpoint', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    // Mounted before it has anything to say: a live region that appears
    // together with its text is not announced.
    const region = document.querySelector('[data-live-input-dropping]');
    expect(region?.getAttribute('role')).toBe('status');
    expect(region?.textContent).toBe('');
    expect(region?.getAttribute('data-live-input-dropping')).toBe('false');
  });

  it('shows no meter for a call another endpoint is carrying', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(document.querySelector('[data-live-level-meter]')).toBeNull();
  });

  it('keeps the microphone while a call is running', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(document.querySelector('[data-live-browser-disconnect]')).toBeNull();
    expect(buttonNamed('live.stop')).toBeTruthy();
  });

  it('asks before taking the call over from another tab', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.otherTabDescription',
    );
    click(buttonNamed('live.browser.takeOver'));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
      takeover: true,
    });
    mocks.result.browserHost.phase = 'connected';
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    mocks.result.browserHost.phase = 'idle';
    mocks.result.status = {
      ...mocks.result.status,
      state: 'idle',
      host: undefined,
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'offers takeover of an idle browser host before starting (controlled: %s)',
    async (controlled) => {
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'idle',
        shortcut: '',
        host: { kind: 'browser' },
      };
      const props = controlled ? { open: true } : {};
      const container = mount(props);
      if (!controlled) click(container.querySelector('button')!);
      await flushRefresh();

      expect(document.querySelector('[data-live-establishing]')).toBeNull();
      expect(mocks.result.browserHost.connect).not.toHaveBeenCalled();
      expect(mocks.result.start).not.toHaveBeenCalled();
      click(buttonNamed('live.browser.takeOver'));
      expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
        takeover: true,
      });
      // A status refresh can still report the old active call while the host
      // reconnects; an explicit takeover must keep its pending start.
      mocks.result.browserHost.phase = 'connecting';
      mocks.result.status = { ...mocks.result.status };
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));

      mocks.result.browserHost.phase = 'connected';
      mocks.result.status.state = 'stopping';
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));
      expect(mocks.result.start).not.toHaveBeenCalled();
      mocks.result.status = { ...mocks.result.status, state: 'idle' };
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));
      await flushRefresh();
      expect(mocks.result.start).toHaveBeenCalledExactlyOnceWith('new');
    },
  );

  it('turns a refused lease into a takeover offer', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'occupied';
    openDialog();

    expect(document.body.textContent).toContain('live.browser.closed.occupied');
    click(buttonNamed('live.browser.takeOver'));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
      takeover: true,
    });
  });

  it('says so when the native Host took the call away', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'superseded-native';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: '1.0.0', protocolVersion: 9 },
    };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.closed.supersededNative',
    );
  });

  it('shows the browser microphone error verbatim', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'microphone';
    mocks.result.browserHost.errorMessage = 'No microphone found.';
    openDialog();

    expect(document.body.textContent).toContain('No microphone found.');
  });

  it('stays a plain remote control while a native Host is attached', async () => {
    mocks.result.nativeSupported = true;
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: '1.0.0', protocolVersion: 9 },
    };
    openDialog();
    await flushRefresh();

    expect(document.querySelector('[data-live-browser-connect]')).toBeNull();
    expect(document.body.textContent).toContain('live.readyDescription');
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(document.body.textContent).not.toContain('live.browser.');
  });

  it('uses the browser immediately on macOS when no native Host is attached', () => {
    mocks.result.nativeSupported = true;
    mocks.result.status = { ...mocks.result.status!, shortcut: 'Command+Q' };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.setupDescription',
    );
    expect(document.body.textContent).not.toContain('live.noFallback');
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
  });
});

describe('mobile Live voice entry', () => {
  it('opens from a controlled secondary entry while keeping the idle trigger hidden', () => {
    const onSupportedChange = vi.fn();
    const container = mount({
      hideInactiveTrigger: true,
      open: true,
      onOpenChange: vi.fn(),
      onSupportedChange,
    });
    expect(container.querySelector('button')).toBeNull();
    expect(
      document.querySelector('[data-web-shell-live-dialog]'),
    ).not.toBeNull();
    expect(onSupportedChange).toHaveBeenCalledWith(true);
    expect(mocks.result.refresh).toHaveBeenCalledOnce();
  });
  it('reports capability arrival and removal on the same mounted root', () => {
    mocks.result.supported = false;
    const onSupportedChange = vi.fn();
    mount({ onSupportedChange });
    expect(onSupportedChange).toHaveBeenLastCalledWith(false);
    for (const supported of [true, false]) {
      mocks.result.supported = supported;
      act(() =>
        mounted
          .at(-1)!
          .root.render(
            <LiveVoiceButton onSupportedChange={onSupportedChange} />,
          ),
      );
      expect(onSupportedChange).toHaveBeenLastCalledWith(supported);
    }
    expect(onSupportedChange).toHaveBeenCalledTimes(3);
  });

  it('forwards controlled trigger opening and closing through the parent', () => {
    const onOpenChange = vi.fn();
    const container = mount({ open: false, onOpenChange });
    click(container.querySelector('button')!);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
    act(() =>
      mounted
        .at(-1)!
        .root.render(<LiveVoiceButton open onOpenChange={onOpenChange} />),
    );
    expect(
      document.querySelector('[data-web-shell-live-dialog]'),
    ).not.toBeNull();
    expect(mocks.result.refresh).toHaveBeenCalledOnce();
    click(
      document.querySelector(
        '[data-web-shell-live-dialog] [data-slot="dialog-close"]',
      )!,
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('shows the pending Voice entry when a controlled mobile entry opens', () => {
    mocks.result.browserSupported = true;
    mocks.result.nativeSupported = false;
    mount({ hideInactiveTrigger: true, open: true });

    expect(mocks.result.begin).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();
  });

  it('returns focus to the supplied mobile entry when the hidden-trigger dialog closes', async () => {
    const fallback = document.createElement('button');
    document.body.append(fallback);
    const onRequestFocusFallback = () => fallback.focus();
    mount({ hideInactiveTrigger: true, open: true, onRequestFocusFallback });
    await act(async () => {
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceButton
            hideInactiveTrigger
            open={false}
            onRequestFocusFallback={onRequestFocusFallback}
          />,
        );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(document.activeElement).toBe(fallback);
  });

  it('keeps the toolbar trigger available during an active call', () => {
    mocks.result.status = {
      ...mocks.result.status!,
      available: true,
      state: 'listening',
    };
    const container = mount({ hideInactiveTrigger: true });
    expect(container.querySelector('[data-active="true"]')).not.toBeNull();
  });

  it('renders compact collapsed idle trigger, connects synchronously on tap, and surfaces closeReason dot', () => {
    mocks.result.browserSupported = true;
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'lost';
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const onActiveChange = vi.fn();

    mount({
      portalContainer: slot,
      portalVariant: 'collapsed',
      hideInactiveTrigger: true,
      onActiveChange,
    });

    expect(onActiveChange).toHaveBeenLastCalledWith(false);
    const trigger = slot.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-live-trigger]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('data-active')).toBe('false');
    expect(trigger!.getAttribute('data-closed-reason')).toBe('lost');
    expect(
      slot.querySelector('[data-web-shell-collapsed-live-closed-dot]'),
    ).not.toBeNull();
    expect(slot.querySelector('[data-live-hangup]')).toBeNull();

    // Clicking connects synchronously inside the user gesture handler.
    let connectedDuringClick = false;
    mocks.result.browserHost.connect.mockImplementationOnce(() => {
      connectedDuringClick = true;
    });
    click(trigger!);
    expect(connectedDuringClick).toBe(true);
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    expect(mocks.result.begin).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'idle';
    mocks.result.browserHost.closeReason = undefined;
  });

  it('renders active collapsed status trigger + quick mic mute without exposing Hangup, and polls inputDropping while dialog is closed', () => {
    vi.useFakeTimers();
    try {
      mocks.result.browserSupported = true;
      mocks.result.browserHost.phase = 'connected';
      mocks.result.browserHost.inputLevel.current = {
        level: 0.2,
        at: 100,
        dropping: false,
      };
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'speaking',
        shortcut: 'Command+Q',
        inputMuted: false,
        host: { kind: 'browser' },
      };
      const slot = document.createElement('div');
      document.body.appendChild(slot);
      const onActiveChange = vi.fn();

      mount({
        portalContainer: slot,
        portalVariant: 'collapsed',
        hideInactiveTrigger: true,
        onActiveChange,
      });

      expect(onActiveChange).toHaveBeenLastCalledWith(true);
      expect(
        slot.querySelector('[data-web-shell-collapsed-live-active]'),
      ).not.toBeNull();
      // Hangup must never appear in the collapsed bar — it stays inside the dialog.
      expect(slot.querySelector('[data-live-hangup]')).toBeNull();

      const muteBtn = slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-live-mute]',
      );
      expect(muteBtn).not.toBeNull();
      expect(muteBtn!.getAttribute('aria-pressed')).toBe('false');
      click(muteBtn!);
      expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });

      const statusTrigger = slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-live-trigger]',
      )!;
      expect(statusTrigger.getAttribute('data-active')).toBe('true');
      expect(statusTrigger.getAttribute('data-state')).toBe('speaking');
      expect(statusTrigger.getAttribute('data-dropping')).toBeNull();

      // Dropping frames surface on the collapsed trigger even while the dialog is closed.
      mocks.result.browserHost.inputLevel.current = {
        level: 0.2,
        at: 200,
        dropping: true,
      };
      act(() => {
        vi.advanceTimersByTime(260);
      });
      expect(statusTrigger.getAttribute('data-dropping')).toBe('true');

      // Opening the dialog exposes Hangup safely inside the dialog.
      click(statusTrigger);
      expect(document.querySelector('[data-live-hangup]')).not.toBeNull();
    } finally {
      mocks.result.browserHost.phase = 'idle';
      mocks.result.browserHost.inputLevel.current = {
        level: 0,
        at: 0,
        dropping: false,
      };
      vi.useRealTimers();
    }
  });

  it('keeps collapsed quick mute enabled during background status polls (loading=true) and disables only while mutating', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'speaking',
      shortcut: 'Command+Q',
      inputMuted: false,
      host: { kind: 'native' },
    };
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    try {
      mocks.result.loading = true;
      mocks.result.mutating = false;
      act(() => {
        root.render(
          <LiveVoiceButton
            portalContainer={slot}
            portalVariant="collapsed"
            hideInactiveTrigger
          />,
        );
      });
      const muteBtn = slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-live-mute]',
      )!;
      expect(muteBtn.disabled).toBe(false);
      click(muteBtn);
      expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });

      mocks.result.loading = false;
      mocks.result.mutating = true;
      act(() => {
        root.render(
          <LiveVoiceButton
            portalContainer={slot}
            portalVariant="collapsed"
            hideInactiveTrigger
          />,
        );
      });
      expect(muteBtn.disabled).toBe(true);
    } finally {
      mocks.result.loading = false;
      mocks.result.mutating = false;
    }
  });

  it('resets inputDropping when an active call ends so a subsequent native-host call starts clean (kills D3)', () => {
    vi.useFakeTimers();
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderCollapsed = () => {
      act(() => {
        root.render(
          <LiveVoiceButton
            portalContainer={slot}
            portalVariant="collapsed"
            hideInactiveTrigger
          />,
        );
      });
    };

    try {
      mocks.result.browserSupported = true;
      mocks.result.browserHost.phase = 'connected';
      mocks.result.browserHost.inputLevel.current = {
        level: 0.2,
        at: 100,
        dropping: true,
      };
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'speaking',
        shortcut: 'Command+Q',
        inputMuted: false,
        host: { kind: 'browser' },
      };
      renderCollapsed();
      act(() => {
        vi.advanceTimersByTime(260);
      });
      expect(
        slot
          .querySelector('[data-web-shell-collapsed-live-trigger]')
          ?.getAttribute('data-dropping'),
      ).toBe('true');

      // End call -> inputDropping must reset immediately while inactive.
      mocks.result.browserHost.phase = 'idle';
      mocks.result.browserHost.inputLevel.current = {
        level: 0,
        at: 200,
        dropping: false,
      };
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
        inputMuted: false,
        host: { kind: 'native' },
      };
      renderCollapsed();

      // Subsequent native-host call (no browser-host poll) starts with data-dropping cleared.
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
        inputMuted: false,
        host: { kind: 'native' },
      };
      renderCollapsed();
      expect(
        slot
          .querySelector('[data-web-shell-collapsed-live-trigger]')
          ?.getAttribute('data-dropping'),
      ).toBeNull();
    } finally {
      mocks.result.browserHost.phase = 'idle';
      mocks.result.browserHost.inputLevel.current = {
        level: 0,
        at: 0,
        dropping: false,
      };
      vi.useRealTimers();
    }
  });

  it('connects browser Host synchronously via prepareOpenFromGesture without double-connecting when controlled open flips true', () => {
    mocks.result.browserSupported = true;
    mocks.result.browserHost.phase = 'idle';
    const ref = createRef<LiveVoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <LiveVoiceButton ref={ref} hideInactiveTrigger open={false} />,
      );
    });

    mocks.result.browserHost.connect.mockImplementationOnce(() => {
      mocks.result.browserHost.phase = 'connecting';
    });
    act(() => {
      ref.current!.prepareOpenFromGesture();
    });
    expect(mocks.result.begin).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();

    // Subsequent controlled open after drawer close does not re-call connect().
    act(() => {
      root.render(<LiveVoiceButton ref={ref} hideInactiveTrigger open />);
    });
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'idle';
  });

  it('marks the inline toolbar trigger with data-web-shell-live-inline-trigger for composer width budgeting', () => {
    mocks.result.browserSupported = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(<LiveVoiceButton />);
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-live-inline-trigger]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('data-active')).toBe('false');
  });
});
