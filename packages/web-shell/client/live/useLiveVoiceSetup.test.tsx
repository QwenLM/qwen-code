// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLiveSetupStatus } from '@qwen-code/sdk';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { getTranslator } from '../i18n';
import {
  useLiveVoiceSetup,
  type UseLiveVoiceSetupResult,
} from './useLiveVoiceSetup';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function status(enabled: boolean): DaemonLiveSetupStatus {
  return {
    v: 1,
    enabled,
    keyConfigured: true,
    model: 'qwen3.5-omni-plus-realtime',
    shortcut: 'Command+E',
    install: { state: enabled ? 'installed' : 'missing' },
    live: {
      v: 1,
      available: enabled,
      state: enabled ? 'idle' : 'unavailable',
      shortcut: 'Command+E',
      requirements: { host: enabled ? 'ready' : 'missing' },
    },
  };
}

const mocks = vi.hoisted(() => {
  const client = {
    liveSetupStatus: vi.fn(),
    updateLiveSetup: vi.fn(),
    retryLiveHostInstall: vi.fn(),
    launchLiveHost: vi.fn(),
  };
  return {
    client,
    workspace: { client, refreshCapabilities: vi.fn(async () => undefined) },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mocks.workspace,
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('useLiveVoiceSetup workspace capabilities', () => {
  let root: Root;
  let setup: UseLiveVoiceSetupResult;

  function Harness() {
    setup = useLiveVoiceSetup(true);
    return null;
  }

  beforeEach(async () => {
    mocks.client.liveSetupStatus.mockResolvedValue(status(false));
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(<Harness />));
  });

  afterEach(() => {
    act(() => root.unmount());
    mocks.workspace.client = mocks.client;
  });

  it('refreshes once per saved toggle, not for duplicate submissions', async () => {
    mocks.client.updateLiveSetup
      .mockResolvedValueOnce(status(true))
      .mockResolvedValueOnce(status(false));
    await act(async () => {
      const save = setup.update({ enabled: true });
      await setup.update({ enabled: true });
      await save;
    });
    expect(mocks.client.updateLiveSetup).toHaveBeenCalledOnce();
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(setup.status?.enabled).toBe(true);

    await act(async () => setup.update({ enabled: false }));
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledTimes(2);
    expect(setup.status?.enabled).toBe(false);
  });

  it('keeps a successful save when the capabilities refresh fails', async () => {
    mocks.client.updateLiveSetup.mockResolvedValueOnce(status(true));
    mocks.workspace.refreshCapabilities.mockRejectedValueOnce(
      new Error('refresh failed'),
    );
    await act(async () => setup.update({ enabled: true }));
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(setup.status).toEqual(status(true));
    expect(setup.error).toBeUndefined();
    expect(setup.mutating).toBe(false);
  });

  it('skips status reads, non-toggle saves and host actions', async () => {
    mocks.client.updateLiveSetup.mockResolvedValueOnce(status(false));
    mocks.client.retryLiveHostInstall.mockResolvedValueOnce(status(false));
    mocks.client.launchLiveHost.mockResolvedValueOnce(status(false));
    await act(async () => {
      await setup.refresh();
      await setup.update({ voice: 'Cherry' });
      await setup.retryInstall();
      await setup.launchHost();
    });
    expect(mocks.workspace.refreshCapabilities).not.toHaveBeenCalled();
  });

  it.each(['unmount', 'client replacement'])(
    'ignores a save that finishes after %s',
    async (scenario) => {
      let finish!: (next: DaemonLiveSetupStatus) => void;
      mocks.client.updateLiveSetup.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
      );
      let save!: Promise<void>;
      act(() => {
        save = setup.update({ enabled: true });
      });
      if (scenario === 'client replacement') {
        mocks.workspace.client = { ...mocks.client };
      }
      await act(async () =>
        root.render(scenario === 'unmount' ? null : <Harness />),
      );
      await act(async () => {
        finish(status(true));
        await save;
      });
      expect(mocks.workspace.refreshCapabilities).not.toHaveBeenCalled();
      expect(setup.status?.enabled).toBe(false);
    },
  );
});

describe('useLiveVoiceSetup', () => {
  it('parks offline setup, localizes the warning and refreshes once on recovery', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    let resolveOld!: (value: DaemonLiveSetupStatus) => void;
    mocks.client.liveSetupStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValue(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup!: UseLiveVoiceSetupResult;
    // App calls this hook above the I18nProvider it renders, so the harness
    // passes its own translator instead of wrapping the component.
    const translate = getTranslator('zh-CN');
    function Harness() {
      setup = useLiveVoiceSetup(true, true, translate);
      return <>{setup.error?.message ?? 'ok'}</>;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Harness />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      await act(async () => availability.check(true));
      expect(container.textContent).toBe('无法连接服务。');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await setup.refresh();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      expect(setup.loading).toBe(false);

      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(setup.status).toEqual(status(true));
      expect(container.textContent).toBe('ok');
      await act(async () => {
        resolveOld(status(false));
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(setup.status).toEqual(status(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(mocks.client.updateLiveSetup).not.toHaveBeenCalled();
      expect(mocks.client.retryLiveHostInstall).not.toHaveBeenCalled();
      expect(mocks.client.launchLiveHost).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      availability.dispose();
    }
  });

  it('retains an in-flight mutation across an outage without racing a recovery read', async () => {
    const { server, availability } = offlineDaemon();
    const oldStatus = { ...status(true), shortcut: 'OLD' };
    const newStatus = { ...status(true), shortcut: 'NEW' };
    mocks.client.liveSetupStatus.mockResolvedValue(oldStatus);
    let finish!: (next: DaemonLiveSetupStatus) => void;
    mocks.client.updateLiveSetup.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    let setup!: UseLiveVoiceSetupResult;
    function Harness() {
      setup = useLiveVoiceSetup(true);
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
      let mutation!: Promise<void>;
      act(() => {
        mutation = setup.update({ enabled: true });
      });
      await act(async () => availability.check(true));
      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      expect(setup.mutating).toBe(true);
      await act(async () => {
        finish(newStatus);
        await mutation;
      });
      expect(setup.status).toEqual(newStatus);
      expect(setup.mutating).toBe(false);
      expect(mocks.client.updateLiveSetup).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      availability.dispose();
    }
  });

  it('loads on opening, polls only during installation, and stops when closed', async () => {
    vi.useFakeTimers();
    mocks.client.liveSetupStatus.mockResolvedValue(status(false));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;
    function Harness({ active }: { active: boolean }) {
      setup = useLiveVoiceSetup(true, active);
      return null;
    }
    const render = async (active: boolean) => {
      await act(async () => root.render(<Harness active={active} />));
    };
    await render(false);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(setup?.supported).toBe(true);
    expect(mocks.client.liveSetupStatus).not.toHaveBeenCalled();
    await render(true);
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
    mocks.client.liveSetupStatus.mockResolvedValue({
      ...status(true),
      install: { state: 'installing' },
    });
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(4);
    await render(false);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(4);
    mocks.client.liveSetupStatus.mockResolvedValue(status(true));
    await render(true);
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(5);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(5);
    act(() => root.unmount());
  });

  it.each(['failed read', 'host starting', 'failed mutation'] as const)(
    'recovers %s while open and stops polling once ready',
    async (scenario) => {
      vi.useFakeTimers();
      const ready = {
        ...status(true),
        live: {
          ...status(true).live,
          requirements: { host: 'ready' as const },
        },
      };
      mocks.client.liveSetupStatus.mockResolvedValue(ready);
      let finishFirst!: (value: DaemonLiveSetupStatus) => void;
      if (scenario === 'failed read')
        mocks.client.liveSetupStatus.mockRejectedValueOnce(
          new Error('offline'),
        );
      if (scenario === 'host starting')
        mocks.client.liveSetupStatus.mockResolvedValueOnce({
          ...ready,
          live: { ...ready.live, requirements: { host: 'missing' } },
        });
      if (scenario === 'failed mutation')
        mocks.client.liveSetupStatus.mockReturnValueOnce(
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
        );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      let setup!: UseLiveVoiceSetupResult;
      function Harness() {
        setup = useLiveVoiceSetup(true);
        return null;
      }
      await act(async () => root.render(<Harness />));
      if (scenario === 'failed mutation') {
        mocks.client.updateLiveSetup.mockRejectedValueOnce(
          new Error('save failed'),
        );
        await act(async () => {
          await setup.update({ enabled: true }).catch(() => undefined);
          finishFirst(ready);
        });
      }
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(setup.status).toEqual(ready);
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      act(() => root.unmount());
    },
  );

  it('stops polling when an installed host never becomes ready', async () => {
    vi.useFakeTimers();
    mocks.client.liveSetupStatus.mockResolvedValue({
      ...status(true),
      live: {
        ...status(true).live,
        requirements: { host: 'missing' as const },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      useLiveVoiceSetup(true);
      return null;
    }
    await act(async () => root.render(<Harness />));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();

    // The host wait polls while it is young.
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBeGreaterThan(1);

    // Once the wait budget is spent the poll stops even though the daemon
    // keeps reporting the host as missing.
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    const settledCalls = mocks.client.liveSetupStatus.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBe(settledCalls);

    // A focus refresh still works as the recovery path.
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBe(
      settledCalls + 1,
    );
    act(() => root.unmount());
  });

  it('does not let an older status poll overwrite a completed mutation', async () => {
    let resolveStatus: ((value: DaemonLiveSetupStatus) => void) | undefined;
    mocks.client.liveSetupStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    mocks.client.updateLiveSetup.mockResolvedValue(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;

    function Harness() {
      setup = useLiveVoiceSetup(true);
      return <span>{setup.status?.enabled ? 'enabled' : 'disabled'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await setup?.update({ enabled: true });
    });
    expect(container.textContent).toBe('enabled');

    await act(async () => {
      resolveStatus?.(status(false));
      await Promise.resolve();
    });
    expect(container.textContent).toBe('enabled');

    act(() => root.unmount());
  });

  it('keeps mutation errors across successful status refreshes', async () => {
    mocks.client.liveSetupStatus.mockResolvedValue(status(false));
    mocks.client.updateLiveSetup
      .mockRejectedValueOnce(new Error('save failed'))
      .mockResolvedValueOnce(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;

    function Harness() {
      setup = useLiveVoiceSetup(true);
      return <span>{setup.error?.message ?? 'ok'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await expect(setup?.update({ enabled: true })).rejects.toThrow(
        'save failed',
      );
    });
    expect(mocks.workspace.refreshCapabilities).not.toHaveBeenCalled();
    expect(container.textContent).toBe('save failed');

    await act(async () => {
      await setup?.refresh();
    });
    expect(container.textContent).toBe('save failed');

    await act(async () => {
      await setup?.update({ enabled: true });
    });
    expect(container.textContent).toBe('ok');

    act(() => root.unmount());
  });

  it('does not contact setup routes when the daemon hides Live', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      return <>{String(useLiveVoiceSetup(false).supported)}</>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(container.textContent).toBe('false');
    expect(mocks.client.liveSetupStatus).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});
