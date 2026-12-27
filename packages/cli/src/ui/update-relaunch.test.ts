/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedSettings } from '../config/settings.js';

const checkForUpdatesDetailed = vi.hoisted(() => vi.fn());
const handleAutoUpdate = vi.hoisted(() => vi.fn());
const getInstallationInfo = vi.hoisted(() => vi.fn());
const performStandaloneUpdate = vi.hoisted(() => vi.fn());
const writeStderrLine = vi.hoisted(() => vi.fn());

vi.mock('./utils/updateCheck.js', () => ({
  checkForUpdatesDetailed,
  // Classification behavior is covered by updateCheck.test.ts; a fixed reason
  // keeps this suite from importing the real update-notifier chain.
  describeUpdateCheckFailure: () => 'registry error',
}));
vi.mock('./handleAutoUpdate.js', () => ({ handleAutoUpdate }));
vi.mock('../utils/installationInfo.js', () => ({ getInstallationInfo }));
vi.mock('./standalone-update.js', () => ({ performStandaloneUpdate }));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine,
}));
vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: (message: string, params?: Record<string, string | number>) =>
    params
      ? message.replace(/\{\{(\w+)\}\}/g, (match, name) =>
          name in params ? String(params[name]) : match,
        )
      : message,
}));

const { updateBeforeRelaunch } = await import('./update-relaunch.js');

describe('updateBeforeRelaunch', () => {
  const settings = {
    merged: { general: { enableAutoUpdate: true } },
  } as LoadedSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: { latest: '2.0.0' },
      },
    });
    getInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
  });

  it('waits for the package-manager update before reporting success', async () => {
    let finishUpdate!: (success: boolean) => void;
    handleAutoUpdate.mockReturnValue(
      new Promise((resolve) => {
        finishUpdate = resolve;
      }),
    );

    const update = updateBeforeRelaunch(settings, '/repo', false);
    await vi.waitFor(() => expect(handleAutoUpdate).toHaveBeenCalledTimes(1));
    expect(writeStderrLine).toHaveBeenCalledWith('Update available');
    expect(writeStderrLine).not.toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );

    finishUpdate(true);
    await expect(update).resolves.toBe(true);

    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );
  });

  it.each([
    ['explicit update', true, true],
    ['background update-on-exit', false, false],
  ] as const)(
    'reports %s failure and returns %s',
    async (_source, relaunchOnFailure, expected) => {
      handleAutoUpdate.mockResolvedValue(false);

      const update = updateBeforeRelaunch(settings, '/repo', relaunchOnFailure);
      await expect(update).resolves.toBe(expected);

      expect(writeStderrLine).toHaveBeenCalledWith(
        'Automatic update failed. Please try updating manually.',
      );
    },
  );

  it('relaunches the old version when the update check fails', async () => {
    checkForUpdatesDetailed.mockResolvedValue({ status: 'error' });

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Failed to check for updates (registry error). Please check your network or registry configuration.',
    );
  });

  it('waits for a standalone host update before relaunching', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    let finishUpdate: (result: 'done') => void;
    performStandaloneUpdate.mockReturnValue(
      new Promise((resolve) => {
        finishUpdate = resolve;
      }),
    );

    const update = updateBeforeRelaunch(settings, '/repo', false);
    await vi.waitFor(() =>
      expect(performStandaloneUpdate).toHaveBeenCalledWith('/qwen', '2.0.0'),
    );
    expect(handleAutoUpdate).not.toHaveBeenCalled();

    finishUpdate!('done');
    await expect(update).resolves.toBe(true);
  });

  it('exits the supervisor for a deferred standalone update', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    performStandaloneUpdate.mockResolvedValue('deferred');

    await expect(updateBeforeRelaunch(settings, '/repo', false)).resolves.toBe(
      false,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update downloaded. It will be applied after you exit this session.',
    );
  });

  it('reports a busy updater without relaunching the old version', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    performStandaloneUpdate.mockRejectedValue(
      Object.assign(new Error('Another update is already in progress'), {
        code: 'QWEN_UPDATE_IN_PROGRESS',
      }),
    );

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      false,
    );
    expect(writeStderrLine.mock.calls).toEqual([
      ['Update available'],
      ['An update is already in progress. Restart Qwen Code when it finishes.'],
    ]);
  });

  it('surfaces the real error when a standalone update throws', async () => {
    const pendingSwapMessage =
      'A previous update left a pending swap at /qwen.new. ' +
      'If no qwen-update.bat process is running, remove the pending swap and .qwen-update.lock, then try again.';
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen',
    });
    performStandaloneUpdate.mockRejectedValue(new Error(pendingSwapMessage));

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    // Full rendered literal, not stringContaining: a catch that printed
    // error.message alone would still contain the pending-swap text while
    // dropping the remediation half this message exists to carry.
    expect(writeStderrLine).toHaveBeenCalledWith(
      `Automatic update failed: ${pendingSwapMessage}. Re-run the installer to update manually.`,
    );
  });

  it('surfaces the real error when the update check throws unexpectedly', async () => {
    checkForUpdatesDetailed.mockRejectedValue(new Error('registry boom'));

    await expect(updateBeforeRelaunch(settings, '/repo', true)).resolves.toBe(
      true,
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Automatic update failed: registry boom. Re-run the installer to update manually.',
    );
  });

  it('forwards releaseTag when updating a Bun AOT preview install before relaunch', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: {
          current: '0.30.8',
          latest: '0.30.9',
          type: 'latest',
          name: '@qwen-code/qwen-code',
          releaseTag: 'bun-aot-preview-v0.30.9-r2',
        },
      },
    });
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/qwen-aot',
    });
    performStandaloneUpdate.mockResolvedValue('done');

    await expect(updateBeforeRelaunch(settings, '/repo', false)).resolves.toBe(
      true,
    );
    expect(performStandaloneUpdate).toHaveBeenCalledWith(
      '/qwen-aot',
      '0.30.9',
      { releaseTag: 'bun-aot-preview-v0.30.9-r2' },
    );
  });
});
