// @vitest-environment jsdom
import { act, useState } from 'react';
import { getByRole, queryByRole } from '@testing-library/dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import {
  MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS,
  UpdateControl,
} from './UpdateControl';

const available: DaemonUpdateStatus = {
  state: 'available',
  currentVersion: '0.24.4',
  latestVersion: '0.24.6',
  canInstall: true,
};
const ready: DaemonUpdateStatus = {
  ...available,
  state: 'ready',
  canInstall: false,
};
// The daemon reports `restarting` from the acknowledged restart until the
// process is replaced. A settled state afterwards means a new process
// answered, which is what the control distinguishes success from failure by.
const restarting: DaemonUpdateStatus = {
  ...ready,
  state: 'restarting',
};
const manual: DaemonUpdateStatus = {
  ...available,
  canInstall: false,
  instructions: [
    'Run the following to update:',
    '  npm install -g @qwen-code/qwen-code@0.24.6',
  ],
};
const client = {
  daemonUpdateStatus: vi.fn<() => Promise<DaemonUpdateStatus>>(),
  prepareDaemonUpdate:
    vi.fn<(options?: { adoptRuntime: true }) => Promise<DaemonUpdateStatus>>(),
  restartDaemonForUpdate: vi.fn<() => Promise<DaemonUpdateStatus>>(),
};
const onError = vi.fn();
const onRestarted = vi.fn();

function render(collapsed = false, language: 'en' | 'zh-CN' = 'en') {
  return mountReact(
    <I18nProvider language={language}>
      <UpdateControl
        client={client}
        collapsed={collapsed}
        currentVersion="0.24.4"
        onError={onError}
        onRestarted={onRestarted}
      />
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  client.daemonUpdateStatus.mockResolvedValue(available);
  client.prepareDaemonUpdate.mockResolvedValue({
    ...available,
    state: 'installing',
  });
  client.restartDaemonForUpdate.mockResolvedValue({
    ...ready,
    state: 'restarting',
  });
});

afterEach(() => {
  cleanupReact();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

describe('UpdateControl', () => {
  it('downloads silently and only shows the update button once ready', async () => {
    const container = render();
    await flushReact();
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(1);
    expect(queryByRole(container, 'button')).toBeNull();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue(ready);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    const button = getByRole(container, 'button', { name: 'Update' });
    expect(button.title).toBe('Update to v0.24.6 and restart');
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  it.each(['up-to-date', 'unavailable', 'available'] as const)(
    'hides unsupported or unprepared updates (%s)',
    async (state) => {
      client.daemonUpdateStatus.mockResolvedValue({
        ...available,
        state,
        canInstall: false,
      });
      const container = render();
      await flushReact();
      expect(queryByRole(container, 'button')).toBeNull();
      expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('surfaces an existing update error with a version after reload', async () => {
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      state: 'error',
      canInstall: false,
      message: 'prepare failed before reload',
    });
    const container = render();
    await flushReact();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe(
      'prepare failed before reload',
    );
    expect(getByRole(container, 'button', { name: 'Update' }).title).toBe(
      'Retry update to v0.24.6',
    );
  });

  it('requires explicit runtime consent before preparing and a separate restart click', async () => {
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      canInstall: false,
      canAdoptRuntime: true,
    });
    const container = render();
    await flushReact();
    expect(getByRole(container, 'button', { name: 'Update' }).title).toBe(
      'Update to v0.24.6 (approval needed)',
    );
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    expect(document.body.textContent).toContain('versioned cache');
    expect(document.body.textContent).toContain(
      'original runtime will not be modified',
    );
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue(ready);
    await act(async () => {
      getByRole(document.body, 'button', {
        name: 'Allow and prepare update',
      }).click();
    });
    expect(client.prepareDaemonUpdate).toHaveBeenCalledExactlyOnceWith({
      adoptRuntime: true,
    });
    expect(getByRole(container, 'button').title).toBe(
      'Update to v0.24.6 and restart',
    );
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  it('shows manual instructions when one-click is unavailable and never restarts', async () => {
    client.daemonUpdateStatus.mockResolvedValue(manual);
    const container = render();
    await flushReact();
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    const button = getByRole(container, 'button', { name: 'Update' });
    expect(button.title).toBe('Update to v0.24.6 (manual)');
    await act(async () => {
      button.click();
    });
    const panel = document.querySelector('[data-web-shell-update-manual]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain(
      'npm install -g @qwen-code/qwen-code@0.24.6',
    );
    expect(panel!.textContent).toContain(
      'cannot be updated from the Web Shell',
    );
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  it('does not promise a command when the instructions are prose', async () => {
    client.daemonUpdateStatus.mockResolvedValue({
      ...manual,
      instructions: ['Running via npx, update not applicable.'],
    });
    const container = render();
    await flushReact();
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    const panel = document.querySelector('[data-web-shell-update-manual]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain(
      'Running via npx, update not applicable.',
    );
    expect(panel!.textContent).toContain('Update guidance:');
    expect(panel!.textContent).not.toContain('Run the following in a terminal');
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  it('keeps the manual-instructions button accessible when collapsed in Chinese', async () => {
    client.daemonUpdateStatus.mockResolvedValue(manual);
    const container = render(true, 'zh-CN');
    await flushReact();
    const button = getByRole(container, 'button', { name: '更新' });
    expect(button.textContent).toBe('');
    expect(button.title).toBe('更新至 v0.24.6（手动）');
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
  });

  it('restarts only on click, tolerates downtime, and reloads after the new version starts', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    const button = getByRole(container, 'button', { name: 'Update' });
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () => {
      button.click();
      button.click();
    });
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(1);
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    client.daemonUpdateStatus.mockRejectedValueOnce(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
  });

  it('compares against the clicked version even if capabilities refresh first', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    let setVersion: (version: string) => void = () => {};
    function Harness() {
      const [version, updateVersion] = useState('0.24.4');
      setVersion = updateVersion;
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion={version}
            onError={onError}
            onRestarted={onRestarted}
          />
        </I18nProvider>
      );
    }
    const container = mountReact(<Harness />);
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => setVersion('0.24.6'));
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
  });

  it('returns to the click-time task URL after navigation during restart', async () => {
    const taskUrl = `${window.location.origin}/session/task-1?workspace=other#turn-2`;
    window.history.replaceState(null, '', taskUrl);
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    window.history.replaceState(null, '', '/');
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledExactlyOnceWith(taskUrl);
  });

  it('reports an explicit restart failure and allows retry', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    client.restartDaemonForUpdate.mockRejectedValueOnce(new Error('failed'));
    const container = render();
    await flushReact();
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    expect(onError).toHaveBeenCalledTimes(1);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(2);
  });

  it('stops waiting and reports when a restart does not finish', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    // Unreachable from the click onward, so the continuous-downtime deadline
    // starts at the click itself.
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  it('keeps waiting while a reachable daemon stages a newer release', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue({
      ...restarting,
      latestVersion: '0.24.9',
    });
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Re-resolving and staging the current latest happens after the 202 and
    // can outlast a deadline measured from the click.
    await act(async () => vi.advanceTimersByTimeAsync(180_000));
    expect(onError).not.toHaveBeenCalled();
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.9',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('measures the restart deadline from continuous downtime, not the click', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(onError).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(onError).not.toHaveBeenCalled();
    expect(onRestarted).not.toHaveBeenCalled();
  });

  it('reports failure when the daemon comes back on the same version', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Process replacement is not guaranteed to land on the new build: the
    // daemon can come back reachable, settled, and unchanged. Waiting for a
    // version change that will never arrive must not hang the control. The
    // settled state here is one that renders an entry, so handing it back is
    // observable rather than hidden by a state that renders nothing anyway.
    client.daemonUpdateStatus.mockResolvedValue(manual);
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      queryByRole(container, 'button', { name: 'Restarting…' }),
    ).toBeNull();
    // The control offers what the daemon now reports immediately, instead of
    // vanishing until the next idle poll a minute later.
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  it('publishes the settled state even when the poll right after it drops', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Clearing the restart re-runs the poll loop, which would normally publish
    // the settled state itself. A daemon that just restarted can drop that
    // very next request, so the failure path must publish what it already has
    // rather than leave a stale restarting status rendering nothing.
    client.daemonUpdateStatus.mockResolvedValueOnce(manual);
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  it('ignores a settled poll that lands before the restart is acknowledged', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    let acknowledge: (value: DaemonUpdateStatus) => void = () => {};
    client.restartDaemonForUpdate.mockReturnValue(
      new Promise<DaemonUpdateStatus>((resolve) => {
        acknowledge = resolve;
      }),
    );
    // Polling starts on the click, before the POST resolves, so a poll can
    // still observe the pre-click state. That is not a daemon that settled
    // after a restart, and must not be reported as a failed update.
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.4',
      canInstall: false,
    });
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    // Once acknowledged, that same settled state does mean the replacement
    // did not land.
    await act(async () => {
      acknowledge(restarting);
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
  });

  it('ignores a stale status response delivered after the acknowledgement', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    // The status request and the restart request are independent, so a poll
    // started before the acknowledgement can still be in flight when the
    // restart resolves, and deliver its pre-restart snapshot afterwards.
    let deliverStale: (value: DaemonUpdateStatus) => void = () => {};
    client.daemonUpdateStatus.mockReturnValueOnce(
      new Promise<DaemonUpdateStatus>((resolve) => {
        deliverStale = resolve;
      }),
    );
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => {
      deliverStale(ready);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    // The update itself still succeeds and must still restore the task URL.
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('gives up on a reachable daemon wedged in restarting', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Reachable throughout, so the unreachability deadline never starts. Only
    // the absolute backstop above the daemon's own staging chain can end this,
    // and it must not fire during a slow but progressing update.
    await act(async () => vi.advanceTimersByTimeAsync(59 * 60_000));
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      queryByRole(container, 'button', { name: 'Restarting…' }),
    ).toBeNull();
    // Giving up must hand back a retryable entry, not vanish: the daemon is
    // still reporting `restarting`, which the render gate hides on its own.
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(1);
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(2);
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
  });

  it('surfaces a background prepare rejection and pauses retries for the same version', async () => {
    client.daemonUpdateStatus.mockResolvedValue(available);
    client.prepareDaemonUpdate.mockRejectedValueOnce(
      new Error('prepare rejected'),
    );
    const container = render();
    await flushReact();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe(
      'prepare rejected',
    );
    const retry = getByRole(container, 'button', { name: 'Update' });
    expect(retry.title).toBe('Retry update to v0.24.6');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.daemonUpdateStatus).toHaveBeenLastCalledWith(true);
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('keeps retry visible and reports failure when a retry refresh still errors', async () => {
    client.daemonUpdateStatus.mockResolvedValueOnce(available);
    client.prepareDaemonUpdate.mockRejectedValueOnce(
      new Error('prepare rejected'),
    );
    const container = render();
    await flushReact();
    expect(onError).toHaveBeenCalledTimes(1);
    const retry = getByRole(container, 'button', { name: 'Update' });
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      state: 'error',
      message: 'still failing',
    });
    await act(async () => {
      retry.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.daemonUpdateStatus).toHaveBeenLastCalledWith(true);
    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[1]![0] as Error).message).toBe('still failing');
    expect(getByRole(container, 'button', { name: 'Update' }).title).toBe(
      'Retry update to v0.24.6',
    );
  });

  it('surfaces an error reported after background update preparation starts', async () => {
    client.daemonUpdateStatus.mockResolvedValue(available);
    const container = render();
    await flushReact();
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(1);
    expect(queryByRole(container, 'button')).toBeNull();
    client.daemonUpdateStatus.mockResolvedValue({
      ...available,
      state: 'error',
      message: 'Managed runtime verification failed',
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe(
      'Managed runtime verification failed',
    );
    const retry = getByRole(container, 'button', { name: 'Update' });
    expect(retry.title).toBe('Retry update to v0.24.6');
    client.daemonUpdateStatus.mockResolvedValue(available);
    await act(async () => {
      retry.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.daemonUpdateStatus).toHaveBeenLastCalledWith(true);
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps background check errors quiet when no update version exists', async () => {
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'error',
      currentVersion: '0.24.6',
      canInstall: false,
      message: 'registry offline',
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onError).not.toHaveBeenCalled();
    expect(queryByRole(container, 'button')).toBeNull();
  });

  it('keeps a retryable entry when the daemon itself reports an error', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    client.daemonUpdateStatus.mockResolvedValue({
      ...restarting,
      state: 'error',
      message: 'Activation failed',
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  it('keeps the collapsed button accessible in Chinese', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render(true, 'zh-CN');
    await flushReact();
    const button = getByRole(container, 'button', { name: '更新' });
    expect(button.textContent).toBe('');
    expect(button.title).toBe('更新至 v0.24.6 并重启');
  });

  it('ignores pending checks and stops polling after unmount', async () => {
    let resolve: (value: DaemonUpdateStatus) => void = () => {};
    client.daemonUpdateStatus.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    render();
    cleanupReact();
    await act(async () => {
      resolve(available);
    });
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);
  });

  it('notifies once per new daemon version observed during idle polling, but not during an active restart', async () => {
    const onDaemonVersionChanged = vi.fn();
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.4',
      canInstall: false,
    });
    mountReact(
      <I18nProvider language="en">
        <UpdateControl
          client={client}
          collapsed={false}
          currentVersion="0.24.4"
          onError={onError}
          onRestarted={onRestarted}
          onDaemonVersionChanged={onDaemonVersionChanged}
        />
      </I18nProvider>,
    );
    await flushReact();
    expect(onDaemonVersionChanged).not.toHaveBeenCalled();

    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onDaemonVersionChanged).toHaveBeenCalledExactlyOnceWith('0.24.6');

    // Subsequent polls reporting the same upgraded version do not re-fire.
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onDaemonVersionChanged).toHaveBeenCalledTimes(1);

    // A later upgrade to a still newer version fires again.
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.7',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onDaemonVersionChanged).toHaveBeenCalledTimes(2);
    expect(onDaemonVersionChanged).toHaveBeenLastCalledWith('0.24.7');
  });

  it('does not invoke onDaemonVersionChanged while this tab is actively restarting the daemon', async () => {
    const onDaemonVersionChanged = vi.fn();
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = mountReact(
      <I18nProvider language="en">
        <UpdateControl
          client={client}
          collapsed={false}
          currentVersion="0.24.4"
          onError={onError}
          onRestarted={onRestarted}
          onDaemonVersionChanged={onDaemonVersionChanged}
        />
      </I18nProvider>,
    );
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onDaemonVersionChanged).not.toHaveBeenCalled();
  });

  it('does not notify idle version changes while restarting even when the polled version differs from the rendered prop', async () => {
    const onDaemonVersionChanged = vi.fn();
    client.daemonUpdateStatus.mockResolvedValue({
      ...ready,
      currentVersion: '0.24.6',
      latestVersion: '0.24.6',
    });
    let setVersion: (version: string) => void = () => {};
    function Harness() {
      const [version, updateVersion] = useState('0.24.4');
      setVersion = updateVersion;
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion={version}
            onError={onError}
            onRestarted={onRestarted}
            onDaemonVersionChanged={onDaemonVersionChanged}
          />
        </I18nProvider>
      );
    }
    const container = mountReact(<Harness />);
    await flushReact();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Clear the dedupe slot through the out-of-band catch-up reset, then move
    // the rendered prop back so it differs again at click time.
    await act(async () => setVersion('0.24.6'));
    await act(async () => setVersion('0.24.4'));
    onDaemonVersionChanged.mockClear();
    client.daemonUpdateStatus.mockResolvedValue({
      ...restarting,
      currentVersion: '0.24.6',
    });
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).not.toHaveBeenCalled();
    expect(onDaemonVersionChanged).not.toHaveBeenCalled();
  });

  it('resets idle-version dedupe once currentVersion catches up and then changes again', async () => {
    const onDaemonVersionChanged = vi.fn();
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    let setVersion: (version: string) => void = () => {};
    function Harness() {
      const [version, updateVersion] = useState('0.24.4');
      setVersion = updateVersion;
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion={version}
            onError={onError}
            onRestarted={onRestarted}
            onDaemonVersionChanged={onDaemonVersionChanged}
          />
        </I18nProvider>
      );
    }
    mountReact(<Harness />);
    await flushReact();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onDaemonVersionChanged).toHaveBeenCalledExactlyOnceWith('0.24.6');

    await act(async () => setVersion('0.24.6'));
    await act(async () => setVersion('0.24.5'));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onDaemonVersionChanged).toHaveBeenCalledTimes(2);
    expect(onDaemonVersionChanged).toHaveBeenLastCalledWith('0.24.6');
  });

  it('honors custom restartUnreachableCapMs beyond the 60s default for slow Managed restarts', async () => {
    expect(MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS).toBe(180_000);
    client.daemonUpdateStatus.mockResolvedValue(ready);
    client.restartDaemonForUpdate.mockResolvedValue(restarting);
    const container = mountReact(
      <I18nProvider language="en">
        <UpdateControl
          client={client}
          collapsed={false}
          currentVersion="0.24.5"
          onError={onError}
          onRestarted={onRestarted}
          restartUnreachableCapMs={MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS}
        />
      </I18nProvider>,
    );
    await flushReact();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    // Still restarting past the 60s default cap without firing an error.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onRestarted).not.toHaveBeenCalled();

    // Server comes back on the new version at 92s -> reloads cleanly.
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('triggers an immediate poll when refreshTrigger increments while idle', async () => {
    client.daemonUpdateStatus.mockResolvedValueOnce({
      state: 'up-to-date',
      currentVersion: '0.24.5',
      canInstall: false,
    });
    let bump: () => void = () => {};
    function Harness() {
      const [tick, setTick] = useState(0);
      bump = () => setTick((n) => n + 1);
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion="0.24.5"
            onError={onError}
            onRestarted={onRestarted}
            refreshTrigger={tick}
          />
        </I18nProvider>
      );
    }
    const container = mountReact(<Harness />);
    await flushReact();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(queryByRole(container, 'button', { name: 'Update' })).toBeNull();

    client.daemonUpdateStatus.mockResolvedValue(ready);
    await act(async () => bump());
    await flushReact();
    expect(getByRole(container, 'button', { name: 'Update' })).toBeTruthy();
  });

  it('serializes refreshTrigger polls behind an in-flight poll and runs the pending check after it settles', async () => {
    let resolveFirst: (value: DaemonUpdateStatus) => void = () => {};
    client.daemonUpdateStatus
      .mockReturnValueOnce(
        new Promise<DaemonUpdateStatus>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce(ready);
    let bump: () => void = () => {};
    function Harness() {
      const [tick, setTick] = useState(0);
      bump = () => setTick((n) => n + 1);
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion="0.24.4"
            onError={onError}
            onRestarted={onRestarted}
            refreshTrigger={tick}
          />
        </I18nProvider>
      );
    }
    const container = mountReact(<Harness />);
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);

    await act(async () => bump());
    await flushReact();
    // The in-flight poll still owns the check loop; no concurrent request.
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({
        state: 'up-to-date',
        currentVersion: '0.24.4',
        canInstall: false,
      });
    });
    await flushReact();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(2);
    expect(getByRole(container, 'button', { name: 'Update' })).toBeTruthy();
  });
});
