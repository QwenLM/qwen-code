// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useLiveVoice, type UseLiveVoiceResult } from './useLiveVoice';
import { getLivePresence, setLivePresence } from './live-presence';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { I18nProvider } from '../i18n';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => {
  const liveStatus = vi.fn();
  const client = {
    liveStatus,
    startLive: vi.fn(),
    stopLive: vi.fn(),
    setLiveMute: vi.fn(),
  };
  return {
    liveStatus,
    client,
    workspace: {
      capabilities: { features: ['realtime_voice'] },
      client,
      refreshCapabilities: vi.fn(async () => undefined),
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mocks.workspace,
}));

const catalogMocks = vi.hoisted(() => ({
  sessionCreated: vi.fn(),
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogMocks,
}));

const browserHostMock = vi.hoisted(() => ({
  phase: 'idle',
  onStatus: undefined as ((status: unknown) => void) | undefined,
}));

vi.mock('./useLiveBrowserHost', () => ({
  useLiveBrowserHost: (options: { onStatus?: (status: unknown) => void }) => {
    browserHostMock.onStatus = options.onStatus;
    return {
      phase: browserHostMock.phase,
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
      muteLocally: vi.fn(),
    };
  },
}));

afterEach(() => {
  setLivePresence(mocks.client as unknown as DaemonClient, undefined);
  document.body.replaceChildren();
  mocks.workspace.client = mocks.client;
  vi.clearAllMocks();
});

describe('useLiveVoice', () => {
  describe('status polling', () => {
    const idle = { v: 1, available: true, state: 'idle', shortcut: '' };
    const unavailable = { ...idle, state: 'unavailable', available: false };
    const browser = { kind: 'browser' };
    let root: ReturnType<typeof createRoot>;
    let live: UseLiveVoiceResult;

    function Harness() {
      live = useLiveVoice();
      return null;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      mocks.workspace.capabilities.features = ['realtime_voice_web'];
      root = createRoot(document.createElement('div'));
    });

    afterEach(() => {
      act(() => root.unmount());
      browserHostMock.phase = 'idle';
      mocks.workspace.capabilities.features = ['realtime_voice'];
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    it.each([
      [15_000, 'idle', idle],
      [
        15_000,
        'idle',
        {
          ...unavailable,
          blocker: 'host_missing',
          requirements: { appshot: 'checking' },
        },
      ],
      [15_000, 'idle', { ...unavailable, blocker: 'host_disconnected' }],
      [15_000, 'idle', { ...unavailable, blocker: 'provider_config' }],
      [1_000, 'idle', { state: 'listening', host: browser }],
      [1_000, 'idle', { state: 'thinking', host: { version: 'native' } }],
      [1_000, 'idle', { state: 'speaking', host: browser }],
      [1_000, 'connecting', { ...unavailable, blocker: 'host_missing' }],
      [
        1_000,
        'connected',
        {
          ...unavailable,
          host: browser,
          blocker: 'appshot',
          requirements: { appshot: 'checking' },
        },
      ],
      [
        1_000,
        'connected',
        {
          ...unavailable,
          host: browser,
          requirements: { provider: 'checking' },
        },
      ],
      [1_000, 'connected', { state: 'starting', host: browser }],
      [1_000, 'connected', { state: 'stopping', host: browser }],
    ])(
      'reads immediately then every %i ms with host phase %s and status %o',
      async (interval, phase, status) => {
        browserHostMock.phase = phase;
        mocks.liveStatus.mockResolvedValue({ ...idle, ...status });
        await act(async () => root.render(<Harness />));
        expect(mocks.liveStatus).toHaveBeenCalledOnce();
        await advance(interval - 1);
        expect(mocks.liveStatus).toHaveBeenCalledOnce();
        await advance(1);
        expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
        await advance(interval);
        expect(mocks.liveStatus).toHaveBeenCalledTimes(3);
      },
    );

    it('keeps the 15 s fallback through pushes, then polls fast on losing the socket until idle', async () => {
      const local = { ...idle, state: 'listening', host: browser };
      browserHostMock.phase = 'connected';
      mocks.liveStatus.mockResolvedValue(local);
      await act(async () => root.render(<Harness />));
      for (const state of ['speaking', 'thinking', 'listening']) {
        await advance(4_000);
        act(() => browserHostMock.onStatus?.({ ...local, state }));
      }
      await advance(2_999);
      expect(mocks.liveStatus).toHaveBeenCalledOnce();
      await advance(1);
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);

      browserHostMock.phase = 'idle';
      mocks.liveStatus.mockResolvedValue(idle);
      await act(async () => root.render(<Harness />));
      await advance(1_000);
      expect(live.status).toEqual(idle);
      await advance(14_999);
      expect(mocks.liveStatus).toHaveBeenCalledTimes(3);
    });

    it('keeps a confirmed call controllable when the start response fails late', async () => {
      mocks.liveStatus.mockResolvedValue(idle);
      await act(async () => root.render(<Harness />));
      mocks.client.startLive.mockImplementationOnce(async () => {
        browserHostMock.onStatus?.({
          ...idle,
          state: 'listening',
          callId: 'established',
        });
        throw new Error('request timed out');
      });
      await act(async () => live.start('new'));
      expect(live.status).toMatchObject({
        state: 'listening',
        callId: 'established',
        message: 'request timed out',
      });
      expect(live.mutating).toBe(false);
    });

    it('refreshes on demand, visibility and focus but skips hidden ticks and focus', async () => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      mocks.liveStatus.mockResolvedValue(idle);
      await act(async () => root.render(<Harness />));
      await act(async () => live.refresh());
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await advance(30_000);
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);

      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mocks.liveStatus).toHaveBeenCalledTimes(3);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(mocks.liveStatus).toHaveBeenCalledTimes(4);
    });

    it('forces a fresh open check instead of joining a stale in-flight poll', async () => {
      let finishFirst!: (value: unknown) => void;
      mocks.liveStatus
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
        )
        .mockResolvedValue({ ...idle, state: 'listening' });
      await act(async () => root.render(<Harness />));
      expect(mocks.liveStatus).toHaveBeenCalledTimes(1);

      await act(async () => live.refresh(true));
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
      expect(live.status?.state).toBe('listening');

      await act(async () => {
        finishFirst(idle);
        await Promise.resolve();
      });
      expect(live.status?.state).toBe('listening');
    });
  });

  it('parks offline polling, localizes the warning and ignores an old read after recovery', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    let resolveOld!: (value: unknown) => void;
    const fresh = { v: 1, available: true, state: 'idle', shortcut: '' };
    mocks.liveStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValue(fresh);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live!: UseLiveVoiceResult;
    function Harness() {
      live = useLiveVoice();
      return <>{live.status?.message ?? live.status?.state}</>;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <I18nProvider language="zh-CN">
              <Harness />
            </I18nProvider>
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      expect(mocks.liveStatus).toHaveBeenCalledOnce();
      await act(async () => availability.check(true));
      expect(container.textContent).toBe('无法连接服务。');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await live.refresh();
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(mocks.liveStatus).toHaveBeenCalledOnce();
      expect(live.loading).toBe(false);

      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
      expect(live.status).toEqual(fresh);
      await act(async () => resolveOld({ ...fresh, state: 'listening' }));
      expect(live.status).toEqual(fresh);
      expect(mocks.client.startLive).not.toHaveBeenCalled();
      expect(mocks.client.stopLive).not.toHaveBeenCalled();
      expect(mocks.client.setLiveMute).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      availability.dispose();
      vi.useRealTimers();
    }
  });

  it('retires the published presence while the daemon is unavailable', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      callId: 'call-1',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      useLiveVoice();
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Harness />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        getLivePresence(mocks.client as unknown as DaemonClient)?.state,
      ).toBe('listening');
      server.healthy = false;
      await act(async () => availability.check(true));
      expect(
        getLivePresence(mocks.client as unknown as DaemonClient),
      ).toBeUndefined();
    } finally {
      act(() => root.unmount());
      availability.dispose();
      vi.useRealTimers();
    }
  });

  it('publishes a pending voice row immediately and discovers its session without reload', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;
    function Harness() {
      live = useLiveVoice();
      return null;
    }
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    act(() => live?.begin());
    expect(
      getLivePresence(mocks.client as unknown as DaemonClient)?.state,
    ).toBe('connecting');

    await act(async () => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'starting',
        shortcut: '',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: '/conversations',
          workspaceId: 'conversations-workspace',
          sessionId: 'voice-session',
        },
      });
      await Promise.resolve();
    });

    expect(catalogMocks.sessionCreated).toHaveBeenCalledWith(
      '/conversations',
      'voice-session',
    );
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(
      getLivePresence(mocks.client as unknown as DaemonClient)?.coordinator
        ?.sessionId,
    ).toBe('voice-session');
    act(() => root.unmount());
  });
  it('keeps asynchronous status updates mounted across StrictMode replay', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      const live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    act(() => {
      root.render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
    });
    expect(container.textContent).toBe('pending');

    await act(async () => {
      resolveStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });

    expect(container.textContent).toBe('idle');
    expect(mocks.liveStatus).toHaveBeenCalledOnce();

    act(() => root.unmount());
  });

  it('serializes mutations before React can commit the mutating state', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
    });
    let resolveStart: ((value: unknown) => void) | undefined;
    mocks.workspace.client.startLive.mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    act(() => {
      first = live?.start('new');
      second = live?.start('new');
    });

    expect(mocks.workspace.client.startLive).toHaveBeenCalledOnce();
    expect(mocks.workspace.client.startLive).toHaveBeenCalledWith('new');

    await act(async () => {
      resolveStart?.({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      });
      await Promise.all([first, second]);
    });

    act(() => root.unmount());
  });

  it('lets stop supersede a pending mute and ignores its late reply', async () => {
    const idle = { v: 1, state: 'idle', shortcut: '', available: true };
    const active = { ...idle, state: 'listening' };
    mocks.liveStatus.mockResolvedValue(active);
    let finishMute!: (value: unknown) => void;
    mocks.client.setLiveMute.mockReturnValueOnce(
      new Promise((resolve) => {
        finishMute = resolve;
      }),
    );
    mocks.client.stopLive.mockResolvedValueOnce(idle);
    const root = createRoot(document.createElement('div'));
    let live!: UseLiveVoiceResult;
    function Harness() {
      live = useLiveVoice();
      return null;
    }
    await act(async () => root.render(<Harness />));
    let pending!: Promise<void>;
    act(() => {
      pending = live.setMute({ inputMuted: true });
    });
    await act(async () => live.stop());
    expect(mocks.client.stopLive).toHaveBeenCalledOnce();
    await act(async () => {
      finishMute({ ...active, inputMuted: true });
      await pending;
    });
    expect(live.status?.state).toBe('idle');
    expect(live.mutating).toBe(false);
    act(() => root.unmount());
  });

  it('clears a stopped call when the host has already disconnected', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      state: 'listening',
      callId: 'owned',
      available: true,
      shortcut: '',
    });
    const root = createRoot(document.createElement('div'));
    function Harness() {
      useLiveVoice();
      return null;
    }
    await act(async () => root.render(<Harness />));
    const client = mocks.client as unknown as DaemonClient;
    expect(getLivePresence(client)?.callId).toBe('owned');
    act(() =>
      browserHostMock.onStatus?.({
        v: 1,
        state: 'unavailable',
        blocker: 'host_disconnected',
        available: false,
        shortcut: '',
      }),
    );
    expect(getLivePresence(client)).toBeUndefined();
    act(() => root.unmount());
  });

  it('does not let an older status poll overwrite a completed mutation', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    mocks.workspace.client.startLive.mockResolvedValue({
      v: 1,
      available: true,
      state: 'listening',
      shortcut: 'Command+Q',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await live?.start('new');
    });
    expect(container.textContent).toBe('listening');

    await act(async () => {
      resolveStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    act(() => root.unmount());
  });

  it('ignores a status response from a replaced workspace client', async () => {
    let resolveOldStatus: ((value: unknown) => void) | undefined;
    const oldClient = {
      liveStatus: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveOldStatus = resolve;
          }),
      ),
      startLive: vi.fn(),
      stopLive: vi.fn(),
      setLiveMute: vi.fn(),
    };
    const newClient = {
      liveStatus: vi.fn().mockResolvedValue({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      }),
      startLive: vi.fn(),
      stopLive: vi.fn(),
      setLiveMute: vi.fn(),
    };
    mocks.workspace.client = oldClient;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      const live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    mocks.workspace.client = newClient;
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    await act(async () => {
      resolveOldStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    act(() => root.unmount());
  });

  it('does not let a slow poll overwrite a fresher pushed status', async () => {
    let resolvePoll: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolvePoll = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      const live = useLiveVoice();
      return (
        <span>
          {live.status?.state ?? 'pending'}|{String(live.loading)}
        </span>
      );
    }
    act(() => root.render(<Harness />));

    // The daemon pushes "speaking" over the Host socket while the poll that
    // was sent earlier is still in flight...
    act(() => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'speaking',
        shortcut: '',
      });
    });
    expect(container.textContent).toBe('speaking|false');

    // ...and that older answer finally arrives.
    await act(async () => {
      resolvePoll?.({ v: 1, available: true, state: 'idle', shortcut: '' });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('speaking|false');
    act(() => root.unmount());
  });

  it('keeps the mutation error when a push lands before the mutation settles', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
    });
    let rejectStart: ((error: Error) => void) | undefined;
    mocks.workspace.client.startLive.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectStart = reject;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return (
        <span>
          {live.status?.state ?? 'pending'}|
          {live.status?.message ?? 'no-message'}
        </span>
      );
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe('idle|no-message');

    let startPromise: Promise<void> | undefined;
    act(() => {
      startPromise = live?.start('new');
    });

    // The daemon pushes the new Host state over the socket before the
    // mutation's HTTP response finishes; the push must not discard the
    // mutation's own outcome.
    act(() => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: '',
      });
    });
    expect(container.textContent).toBe('listening|no-message');

    await act(async () => {
      rejectStart?.(new Error('provider validation failed'));
      await startPromise;
    });

    expect(container.textContent).toBe('error|provider validation failed');
    act(() => root.unmount());
  });

  it('does not start a status poll while a mutation is in flight', async () => {
    vi.useFakeTimers();
    try {
      mocks.liveStatus.mockResolvedValue({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      let resolveStart: ((value: unknown) => void) | undefined;
      mocks.workspace.client.startLive.mockReturnValue(
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      let live: UseLiveVoiceResult | undefined;

      function Harness() {
        live = useLiveVoice();
        return <span>{live.status?.state ?? 'pending'}</span>;
      }

      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });
      expect(container.textContent).toBe('idle');

      let startPromise: Promise<void> | undefined;
      act(() => {
        startPromise = live?.start('new');
      });

      // Even an idle tick would race the mutation's own delivered status.
      await act(async () => {
        vi.advanceTimersByTime(15_100);
      });

      // The mutation settles only after that: its outcome must stand.
      await act(async () => {
        resolveStart?.({
          v: 1,
          available: true,
          state: 'listening',
          shortcut: 'Command+Q',
        });
        await startPromise;
      });

      expect(container.textContent).toBe('listening');
      expect(mocks.liveStatus).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not stack duplicate polls while pushes keep arriving', async () => {
    vi.useFakeTimers();
    try {
      // A slow daemon: the poll never settles within the test.
      mocks.liveStatus.mockReturnValue(new Promise(() => {}));
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function Harness() {
        const live = useLiveVoice();
        return <span>{live.status?.state ?? 'pending'}</span>;
      }
      act(() => root.render(<Harness />));

      // Each push bumps the poll generation to retire stale answers; the
      // interval must not turn that into a new request while one is in
      // flight (a Host call pushes several times per second).
      for (let i = 0; i < 2; i++) {
        act(() => {
          browserHostMock.onStatus?.({
            v: 1,
            available: true,
            state: 'speaking',
            shortcut: '',
          });
        });
        await act(async () => {
          vi.advanceTimersByTime(1_100);
        });
      }

      expect(mocks.liveStatus).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});
