// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import {
  DaemonUpdateStatusRow,
  type DaemonUpdateStatusClient,
} from './DaemonUpdateStatusRow';

const upToDate: DaemonUpdateStatus = {
  state: 'up-to-date',
  currentVersion: '0.30.3',
  latestVersion: '0.30.3',
  canInstall: false,
};

const available: DaemonUpdateStatus = {
  state: 'available',
  currentVersion: '0.30.3',
  latestVersion: '0.31.0',
  canInstall: true,
};

const ready: DaemonUpdateStatus = {
  ...available,
  state: 'ready',
  canInstall: false,
};

const manual: DaemonUpdateStatus = {
  ...available,
  canInstall: false,
  instructions: ['npm install -g @qwen-code/qwen-code@0.31.0'],
};

function makeClient() {
  return {
    daemonUpdateStatus:
      vi.fn<(refresh?: boolean) => Promise<DaemonUpdateStatus>>(),
    prepareDaemonUpdate:
      vi.fn<
        (options?: { adoptRuntime: true }) => Promise<DaemonUpdateStatus>
      >(),
  };
}

function render(
  client: DaemonUpdateStatusClient,
  language: 'en' | 'zh-CN' = 'en',
) {
  return mountReact(
    <I18nProvider language={language}>
      <DaemonUpdateStatusRow client={client} currentVersion="0.30.3" />
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  cleanupReact();
  vi.useRealTimers();
});

describe('DaemonUpdateStatusRow', () => {
  it('checks once on mount without polling and shows the up-to-date version', async () => {
    vi.useFakeTimers();
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue(upToDate);
    const container = render(client);
    await flushReact();

    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);
    expect(client.daemonUpdateStatus).toHaveBeenNthCalledWith(1, false);
    expect(container.textContent).toContain('Up to date (v0.30.3)');
    expect(
      container.querySelector('[data-daemon-update-status="up-to-date"]'),
    ).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();

    const checkButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-update-check]',
    )!;
    await act(async () => {
      checkButton.click();
    });
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(2);
    expect(client.daemonUpdateStatus).toHaveBeenNthCalledWith(2, true);
  });

  it('checks once on mount under StrictMode', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue(upToDate);
    const container = mountReact(
      <StrictMode>
        <I18nProvider language="en">
          <DaemonUpdateStatusRow client={client} currentVersion="0.30.3" />
        </I18nProvider>
      </StrictMode>,
    );
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);
    expect(client.daemonUpdateStatus).toHaveBeenCalledWith(false);
    expect(container.textContent).toContain('Up to date (v0.30.3)');
  });

  it('prepares an installable update once even if clicked repeatedly, then shows ready', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue(available);
    let resolvePrepare: (value: DaemonUpdateStatus) => void = () => {};
    client.prepareDaemonUpdate.mockImplementation(
      () =>
        new Promise<DaemonUpdateStatus>((resolve) => {
          resolvePrepare = resolve;
        }),
    );
    const container = render(client);
    await flushReact();

    expect(container.textContent).toContain('Update 0.31.0 available');
    const prepareButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-update-prepare]',
    )!;
    await act(async () => {
      prepareButton.click();
      prepareButton.click();
    });
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(1);
    expect(prepareButton.disabled).toBe(true);

    await act(async () => {
      resolvePrepare(ready);
    });
    await flushReact();
    expect(container.textContent).toContain(
      '0.31.0 ready — restart from the sidebar',
    );
    expect(
      container.querySelector('[data-daemon-update-status="ready"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-daemon-update-prepare]')).toBeNull();
  });

  it('does not report a background check error as a failed preparation', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      state: 'error',
      canInstall: false,
      message: 'registry unreachable',
    });
    const container = render(client);
    await flushReact();
    expect(container.textContent).toContain('Automatic update unavailable');
    expect(container.querySelector('[data-daemon-update-error]')).toBeNull();
  });

  it('shows manual update guidance without a prepare button', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue(manual);
    const container = render(client);
    await flushReact();
    expect(container.textContent).toContain('Manual update required (0.31.0)');
    expect(container.querySelector('[data-daemon-update-prepare]')).toBeNull();
  });

  it('degrades quietly for unsupported, unavailable, and failed checks', async () => {
    const unsupportedClient = makeClient();
    unsupportedClient.daemonUpdateStatus.mockResolvedValue({
      state: 'unavailable',
      canInstall: false,
      message: 'not supported',
    });
    const unsupported = render(unsupportedClient);
    await flushReact();
    expect(unsupported.textContent).toContain('Automatic update unavailable');

    const failingClient = makeClient();
    failingClient.daemonUpdateStatus.mockRejectedValue(new Error('404'));
    const failing = render(failingClient);
    await flushReact();
    expect(failing.textContent).toContain('Update check failed');

    cleanupReact();
    const missing = render({
      daemonUpdateStatus: makeClient().daemonUpdateStatus,
    });
    await flushReact();
    expect(missing.textContent).toBe('');
  });

  it('drops a late response after unmount without errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = makeClient();
      let resolveStatus: (value: DaemonUpdateStatus) => void = () => {};
      client.daemonUpdateStatus.mockImplementation(
        () =>
          new Promise<DaemonUpdateStatus>((resolve) => {
            resolveStatus = resolve;
          }),
      );
      const container = render(client);
      cleanupReact();
      await act(async () => {
        resolveStatus(upToDate);
      });
      await flushReact();
      expect(container.isConnected).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('prepares an adoptable explicit runtime with adoption consent', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      canInstall: false,
      canAdoptRuntime: true,
    });
    client.prepareDaemonUpdate.mockResolvedValue({
      ...available,
      state: 'ready',
      canInstall: false,
      canAdoptRuntime: false,
    });
    const container = render(client);
    await flushReact();
    expect(container.textContent).toContain(
      'Update to v0.31.0 (approval needed)',
    );
    expect(container.textContent).toContain(
      'Local Managed will use the runtime from Qwen’s versioned cache.',
    );
    expect(container.textContent).not.toContain('Manual update required');
    const prepareButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-update-prepare]',
    )!;
    expect(prepareButton.textContent).toContain('Allow and prepare update');
    expect(prepareButton.title).toContain(
      'Local Managed will use the runtime from Qwen’s versioned cache.',
    );
    await act(async () => {
      prepareButton.click();
    });
    await flushReact();
    expect(client.prepareDaemonUpdate).toHaveBeenCalledExactlyOnceWith({
      adoptRuntime: true,
    });
    expect(container.textContent).toContain(
      '0.31.0 ready — restart from the sidebar',
    );
  });

  it('surfaces a failed preparation and keeps the retry action available', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      canInstall: false,
      canAdoptRuntime: true,
    });
    client.prepareDaemonUpdate.mockRejectedValueOnce(new Error('conflict'));
    const container = render(client);
    await flushReact();
    const prepareButton = container.querySelector<HTMLButtonElement>(
      '[data-daemon-update-prepare]',
    )!;
    await act(async () => {
      prepareButton.click();
    });
    await flushReact();
    expect(container.textContent).toContain(
      'Update could not finish. Check the service connection and retry.',
    );
    expect(
      container.querySelector('[data-daemon-update-prepare]'),
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-daemon-update-check]')!
        .click();
    });
    await flushReact();
    expect(container.textContent).not.toContain(
      'Update could not finish. Check the service connection and retry.',
    );
  });

  it('polls an installing update to completion or error', async () => {
    vi.useFakeTimers();
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValueOnce({
      ...available,
      canInstall: false,
      canAdoptRuntime: true,
    });
    client.prepareDaemonUpdate.mockResolvedValueOnce({
      ...available,
      state: 'installing',
      canInstall: false,
    });
    client.daemonUpdateStatus.mockResolvedValueOnce({
      ...available,
      state: 'error',
      canInstall: false,
      message: 'mirror unavailable',
    });
    const container = render(client);
    await flushReact();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-daemon-update-prepare]')!
        .click();
    });
    await flushReact();
    expect(container.textContent).toContain('Preparing update 0.31.0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(
      'Update could not finish. Check the service connection and retry.',
    );
  });

  it('surfaces an explicit check failure while the row shows installing', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValueOnce(available);
    client.prepareDaemonUpdate.mockResolvedValueOnce({
      ...available,
      state: 'installing',
      canInstall: false,
    });
    client.daemonUpdateStatus.mockRejectedValueOnce(new Error('offline'));
    const container = render(client);
    await flushReact();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-daemon-update-prepare]')!
        .click();
    });
    await flushReact();
    expect(container.textContent).toContain('Preparing update 0.31.0');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-daemon-update-check]')!
        .click();
    });
    await flushReact();
    expect(container.textContent).toContain('Update check failed');
    expect(
      container.querySelector('[data-daemon-update-status="unavailable"]'),
    ).not.toBeNull();
  });

  it('keeps polling through a transient status request failure', async () => {
    vi.useFakeTimers();
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValueOnce({
      ...available,
      canInstall: false,
      canAdoptRuntime: true,
    });
    client.prepareDaemonUpdate.mockResolvedValueOnce({
      ...available,
      state: 'installing',
      canInstall: false,
    });
    client.daemonUpdateStatus.mockRejectedValueOnce(new Error('offline'));
    client.daemonUpdateStatus.mockResolvedValueOnce({
      ...available,
      state: 'ready',
      canInstall: false,
    });
    const container = render(client);
    await flushReact();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-daemon-update-prepare]')!
        .click();
    });
    await flushReact();
    expect(container.textContent).toContain('Preparing update 0.31.0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Preparing update 0.31.0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain(
      '0.31.0 ready — restart from the sidebar',
    );
  });

  it('renders localized copy in Chinese', async () => {
    const client = makeClient();
    client.daemonUpdateStatus.mockResolvedValue(upToDate);
    const container = render(client, 'zh-CN');
    await flushReact();
    expect(container.textContent).toContain('更新');
    expect(container.textContent).toContain('已是最新');
    expect(container.textContent).toContain('检查更新');
  });
});
